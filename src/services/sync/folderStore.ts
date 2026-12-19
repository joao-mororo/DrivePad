import type { DrivePadDatabase } from '@/database/db'
import { byId, folderIdOf, folderNameFromRemote, repairHierarchy } from '@/features/folders/folderRules'
import { enqueue } from '@/services/storage/syncQueueRepository'
import type { Folder } from '@/types/folder'
import type { DriveFile } from '@/types/google'
import type { SyncQueueItem } from '@/types/note'

/** A folder as it is in Drive, with its place translated to local IDs. */
export interface RemoteFolder {
  id: string
  file: DriveFile
  parentId: string | null
}

/** What was sent to Drive for a folder. */
export type SentFolder = Pick<Folder, 'name' | 'parentId'>

const differsFromDrive = (f: Folder) => f.driveFolderId === null || f.name !== f.syncedName || f.parentId !== f.syncedParentId

/** Base fields describing the Drive folder. The local name is kept as the base while Drive's name is the known one. */
function remoteBase({ file, parentId }: RemoteFolder, known?: Folder) {
  return {
    driveFolderId: file.id,
    remoteName: file.name,
    remoteVersion: file.version ?? null,
    syncedName: known?.syncedName && known.remoteName === file.name ? known.syncedName : folderNameFromRemote(file.name),
    syncedParentId: parentId,
  }
}

const isSame = (a: Folder | undefined, b: Folder) => a !== undefined && a.unseenSince === b.unseenSince && (Object.keys(b) as (keyof Folder)[]).every((k) => a[k] === b[k])

/**
 * Local writes the sync engine makes about folders. The state to send is never
 * counted: it is the difference between the folder and its base, so a change
 * made by the user while a request is in flight is always noticed.
 */
export function createFolderStore(database: DrivePadDatabase, now: () => number) {
  const rw = <T>(fn: () => Promise<T>) =>
    database.transaction('rw', [database.folders, database.notes, database.syncQueue], fn)

  /** Writes what changed and keeps the queue in step: one item while there is something to send, none otherwise. */
  async function save(before: ReadonlyMap<string, Folder>, after: Iterable<Folder>) {
    const items = new Map((await database.syncQueue.toArray()).map((i) => [i.noteId, i]))
    for (const folder of after) {
      if (folder.accountId === null) folder.syncStatus = 'synced'
      else if (folder.deletedAt === null) folder.syncStatus = differsFromDrive(folder) ? 'pending' : 'synced'
      if (!isSame(before.get(folder.id), folder)) await database.folders.put(folder)
      const item = items.get(folder.id)
      if (folder.syncStatus === 'synced') {
        if (item?.id !== undefined) await database.syncQueue.delete(item.id)
        continue
      }
      // An item that is already there keeps its backoff.
      const operation = folder.deletedAt === null ? 'upsert' : 'delete'
      if (item?.operation !== operation) await enqueue(database, folder.id, operation, now(), 'folder')
    }
  }

  const loadAll = async () => {
    const rows = await database.folders.toArray()
    return { before: byId(rows.map((r) => ({ ...r }))), map: byId(rows) }
  }

  const created = (remote: RemoteFolder, accountId: string): Folder => {
    const base = remoteBase(remote)
    return {
      id: remote.id,
      name: base.syncedName,
      parentId: remote.parentId,
      accountId,
      createdAt: Date.parse(remote.file.createdTime) || now(),
      updatedAt: Date.parse(remote.file.modifiedTime ?? '') || now(),
      deletedAt: null,
      syncStatus: 'synced',
      ...base,
    }
  }

  return {
    get: (id: string) => database.folders.get(id),

    /** Folders of the account, tombstones included. */
    forAccount: (accountId: string) => database.folders.where('accountId').equals(accountId).toArray(),

    async dueItems(accountId: string): Promise<SyncQueueItem[]> {
      const mine = new Set(await database.folders.where('accountId').equals(accountId).primaryKeys())
      const items = await database.syncQueue.orderBy('id').toArray()
      return items.filter((i) => i.entity === 'folder' && i.status !== 'processing' && i.nextAttemptAt <= now() && mine.has(i.noteId))
    },

    /**
     * Combines Drive's hierarchy with the local one, in one transaction:
     * - three-way per field: what was changed only there is taken, what was
     *   changed here and not sent yet stays;
     * - `gone` (in the trash, deleted forever, let go of or moved out of DrivePad): the
     *   folder is deleted here too, even with pending changes. Its notes are
     *   handled by `settleNotes`, never deleted;
     * - `seen`: folders that Drive did show (see `unseenSince`);
     * - the result is repaired into a valid tree (`repairHierarchy`).
     */
    async applyRemote(accountId: string, live: readonly RemoteFolder[], gone: ReadonlySet<string>, seen: Iterable<string> = []): Promise<void> {
      await rw(async () => {
        const { before, map } = await loadAll()
        for (const remote of live) {
          const folder = map.get(remote.id)
          if (!folder) {
            map.set(remote.id, created(remote, accountId))
            continue
          }
          if (folder.accountId !== accountId) continue
          const base = remoteBase(remote, folder)
          if (folder.deletedAt !== null) {
            // A deletion not confirmed yet still stands; a confirmed one means it was restored elsewhere.
            if (folder.syncStatus === 'synced') Object.assign(folder, { deletedAt: null, name: base.syncedName, parentId: base.syncedParentId })
          } else if (folder.driveFolderId !== null) {
            if (folder.name === folder.syncedName) folder.name = base.syncedName
            if (folder.parentId === folder.syncedParentId) folder.parentId = base.syncedParentId
          }
          Object.assign(folder, base)
        }
        for (const id of seen) delete map.get(id)?.unseenSince
        for (const id of gone) {
          const folder = map.get(id)
          if (folder?.accountId === accountId) Object.assign(folder, { deletedAt: folder.deletedAt ?? now(), syncStatus: 'synced' })
        }
        repairHierarchy([...map.values()].filter((f) => f.deletedAt === null))
        await save(before, map.values())
      })
    },

    /** These folders must be deleted (again) once their notes are out: see `rescue` in the engine. */
    async deleteAgain(accountId: string, folders: readonly RemoteFolder[]): Promise<void> {
      await rw(async () => {
        const { before, map } = await loadAll()
        for (const remote of folders) {
          const folder = map.get(remote.id) ?? created(remote, accountId)
          if (folder.accountId !== accountId) continue
          Object.assign(folder, remoteBase(remote, folder), { deletedAt: folder.deletedAt ?? now(), syncStatus: 'pending' })
          map.set(folder.id, folder)
        }
        await save(before, map.values())
      })
    },

    /**
     * Notes whose folder no longer exists go to the root (a change to send).
     * Also queues notes whose place differs from Drive's with nothing pending
     * (a conflict was settled in favour of Drive's text while a move waited).
     */
    async settleNotes(accountId: string): Promise<void> {
      await rw(async () => {
        const live = new Set((await database.folders.toArray()).filter((f) => f.deletedAt === null).map((f) => f.id))
        const placed = await database.notes.orderBy('folderId').toArray() // only notes in a folder are in this index
        const mine = await database.notes.where('accountId').equals(accountId).toArray()
        for (const note of byId([...placed, ...mine]).values()) {
          if (note.deletedAt !== null) continue
          const folderId = folderIdOf(note)
          const lost = folderId !== null && !live.has(folderId)
          const unsent =
            note.accountId === accountId &&
            note.driveFileId !== null &&
            note.syncStatus !== 'conflict' &&
            note.localVersion <= note.syncedVersion &&
            folderId !== (note.syncedFolderId ?? null)
          if (!lost && !unsent) continue
          await database.notes.update(note.id, {
            folderId: lost ? null : folderId,
            localVersion: note.localVersion + 1,
            syncStatus: note.syncStatus === 'conflict' ? 'conflict' : 'pending',
          })
          await enqueue(database, note.id, 'upsert', now())
        }
      })
    },

    /** Drive confirmed what was sent. Anything changed here meanwhile stays pending. */
    async recordPushed(id: string, sent: SentFolder, file: DriveFile, inPlace: boolean, created = false): Promise<void> {
      await rw(async () => {
        const folder = await database.folders.get(id)
        if (!folder) return
        const before = byId([{ ...folder }])
        Object.assign(folder, { driveFolderId: file.id, remoteVersion: file.version ?? null })
        if (created) folder.unseenSince = now()
        // A change made in Drive at the same time is left for the next pull to find.
        if (file.name === sent.name || file.name === folder.remoteName) Object.assign(folder, { remoteName: file.name, syncedName: sent.name })
        if (inPlace) folder.syncedParentId = sent.parentId
        await save(before, [folder])
        // Still something to send: a new change, not a retry.
        if (folder.syncStatus === 'pending') await enqueue(database, id, folder.deletedAt === null ? 'upsert' : 'delete', now(), 'folder')
      })
    },

    /** Drive showed the new folder: from now on, not finding it means that it is gone. */
    async folderSeen(id: string): Promise<void> {
      await database.folders.update(id, { unseenSince: undefined })
    },

    /** Deletion confirmed in Drive (or nothing was there). The tombstone stays. */
    async recordDeleted(id: string, file: DriveFile | null): Promise<void> {
      await rw(async () => {
        const folder = await database.folders.get(id)
        if (!folder || folder.deletedAt === null) return
        const before = byId([{ ...folder }])
        Object.assign(folder, { syncStatus: 'synced' }, file ? { remoteVersion: file.version ?? null } : {})
        await save(before, [folder])
      })
    },

    /** DrivePad's own folder is gone: live folders are created again in the new one. Runs inside the caller's transaction. */
    async forgetRemote(accountId: string): Promise<void> {
      const { before, map } = await loadAll()
      for (const folder of map.values()) {
        if (folder.accountId !== accountId) continue
        Object.assign(folder, { driveFolderId: null, remoteName: null, remoteVersion: null, syncedName: null, syncedParentId: null })
        delete folder.unseenSince
        if (folder.deletedAt !== null) folder.syncStatus = 'synced'
      }
      await save(before, map.values())
    },
  }
}

export type FolderStore = ReturnType<typeof createFolderStore>
