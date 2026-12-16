import { db as defaultDb, type DrivePadDatabase } from '@/database/db'
import {
  accountsCompatible,
  ancestryOf,
  byId,
  FOLDER_MAX_DEPTH,
  folderMoveError,
  type FolderResult,
  siblingsOf,
  subtreeIds,
  tooDeep,
  validateFolderName,
} from '@/features/folders/folderRules'
import type { Folder } from '@/types/folder'
import { enqueue } from './syncQueueRepository'

const GONE = { ok: false, error: 'A pasta não existe mais.' } as const

export async function liveFolders(database: DrivePadDatabase): Promise<Folder[]> {
  return database.folders.filter((f) => f.deletedAt === null).toArray()
}

/** Saves a local change of a folder and, if it syncs with an account, its place in the queue. */
async function change(database: DrivePadDatabase, folder: Folder, changes: Partial<Folder>, timestamp: number) {
  const synced = (changes.accountId ?? folder.accountId) !== null
  await database.folders.update(folder.id, { ...changes, ...(synced ? { syncStatus: 'pending' } : {}) })
  const deleted = (changes.deletedAt ?? folder.deletedAt) !== null
  if (synced) await enqueue(database, folder.id, deleted ? 'delete' : 'upsert', timestamp, 'folder')
}

/**
 * Something that syncs with `accountId` is being put in `folderId`: folders on
 * the way that exist only on this device start to sync with that account too,
 * or the item would have nowhere to go in Drive. Must run in a transaction with
 * `folders` and `syncQueue`. Returns false if a folder belongs to another account.
 */
export async function linkFolderChain(
  database: DrivePadDatabase,
  folderId: string | null,
  accountId: string | null,
  timestamp: number,
): Promise<boolean> {
  if (folderId === null || accountId === null) return true
  const live = await liveFolders(database)
  const chain = ancestryOf(byId(live), folderId)
  if (!chain.every((f) => accountsCompatible(accountId, f.accountId))) return false
  for (const folder of chain) if (folder.accountId === null) await change(database, folder, { accountId }, timestamp)
  return true
}

/**
 * Local changes to the folder hierarchy. Like notes, every change is saved
 * together with its sync intent in one transaction, and never waits for Drive.
 */
export function createFoldersRepository(database: DrivePadDatabase, now: () => number = Date.now) {
  const rw = <T>(fn: () => Promise<T>) =>
    database.transaction('rw', [database.folders, database.notes, database.syncQueue], fn)

  return {
    listActive: () => liveFolders(database),

    get: (id: string) => database.folders.get(id),

    /** A subfolder belongs to the account of its parent; a top folder, to the connected one (`accountId`). */
    async create(input: { name: string; parentId?: string | null; accountId?: string | null }): Promise<FolderResult<Folder>> {
      return rw(async () => {
        const live = await liveFolders(database)
        const parentId = input.parentId ?? null
        const chain = ancestryOf(byId(live), parentId)
        if (parentId !== null && chain.length === 0) return GONE
        if (chain.length >= FOLDER_MAX_DEPTH) return { ok: false, error: tooDeep } as const
        const name = validateFolderName(input.name, siblingsOf(live, parentId).map((f) => f.name))
        if (!name.ok) return name
        const timestamp = now()
        const accountId = parentId === null ? (input.accountId ?? null) : chain[chain.length - 1].accountId
        const folder: Folder = {
          id: crypto.randomUUID(),
          name: name.value,
          parentId,
          accountId,
          createdAt: timestamp,
          updatedAt: timestamp,
          deletedAt: null,
          syncStatus: accountId === null ? 'synced' : 'pending',
          driveFolderId: null,
          remoteName: null,
          remoteVersion: null,
          syncedName: null,
          syncedParentId: null,
        }
        await database.folders.add(folder)
        if (accountId !== null) await enqueue(database, folder.id, 'upsert', timestamp, 'folder')
        return { ok: true, value: folder } as const
      })
    },

    async rename(id: string, rawName: string): Promise<FolderResult<string>> {
      return rw(async () => {
        const live = await liveFolders(database)
        const folder = live.find((f) => f.id === id)
        if (!folder) return GONE
        const name = validateFolderName(rawName, siblingsOf(live, folder.parentId, id).map((f) => f.name))
        if (!name.ok || name.value === folder.name) return name
        const timestamp = now()
        await change(database, folder, { name: name.value, updatedAt: timestamp }, timestamp)
        return name
      })
    },

    /** Moves the folder with everything inside it: only its own parent changes. */
    async move(id: string, parentId: string | null): Promise<FolderResult<null>> {
      return rw(async () => {
        const live = byId(await liveFolders(database))
        const folder = live.get(id)
        if (!folder) return GONE
        const error = folderMoveError(folder, parentId, live)
        if (error) return { ok: false, error } as const
        const timestamp = now()
        await linkFolderChain(database, parentId, folder.accountId, timestamp)
        await change(database, folder, { parentId, updatedAt: timestamp }, timestamp)
        return { ok: true, value: null } as const
      })
    },

    /**
     * Deletes the folder and its subfolders. Their notes are never deleted: in
     * the same transaction they go to the root (same IDs, text, dates and
     * history). In Drive, the sync engine moves the notes out first and only
     * then removes the folders, innermost first.
     */
    async remove(id: string): Promise<{ notes: number; folders: number } | null> {
      return rw(async () => {
        const live = await liveFolders(database)
        if (!live.some((f) => f.id === id)) return null
        const timestamp = now()
        const ids = subtreeIds(live, id)
        const inside = (await database.notes.where('folderId').anyOf(ids).toArray()).filter((n) => n.deletedAt === null)
        for (const note of inside) {
          await database.notes.update(note.id, {
            folderId: null,
            localVersion: note.localVersion + 1,
            syncStatus: note.syncStatus === 'conflict' ? 'conflict' : 'pending',
          })
          await enqueue(database, note.id, 'upsert', timestamp)
        }
        const folders = byId(live)
        for (const folderId of ids) await change(database, folders.get(folderId)!, { deletedAt: timestamp }, timestamp)
        return { notes: inside.length, folders: ids.length }
      })
    },

    /** Explicit choice to sync a local folder: it, its parents, its subfolders and the local notes inside them. */
    async linkToAccount(id: string, accountId: string): Promise<{ notes: number } | null> {
      return rw(async () => {
        const timestamp = now()
        if (!(await linkFolderChain(database, id, accountId, timestamp))) return null
        const live = await liveFolders(database)
        const ids = subtreeIds(live, id)
        const folders = byId(live)
        const taken = new Set<string>()
        for (const folderId of ids) {
          const folder = folders.get(folderId)
          if (!folder) return null
          if (folder.accountId !== null && folder.accountId !== accountId) taken.add(folderId)
          if (folder.accountId === null && !taken.has(folder.parentId ?? '')) await change(database, folder, { accountId }, timestamp)
        }
        let notes = 0
        for (const note of await database.notes.where('folderId').anyOf(ids).toArray()) {
          if (note.deletedAt !== null || note.accountId !== null || taken.has(note.folderId!)) continue
          await database.notes.update(note.id, { accountId, syncStatus: 'pending' })
          await enqueue(database, note.id, 'upsert', timestamp)
          notes++
        }
        return { notes }
      })
    },
  }
}

export type FoldersRepository = ReturnType<typeof createFoldersRepository>

export const foldersRepository = createFoldersRepository(defaultDb)
