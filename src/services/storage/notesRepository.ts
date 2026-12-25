import { db as defaultDb, type DrivePadDatabase } from '@/database/db'
import {
  DEFAULT_FORMAT,
  DEFAULT_TITLE,
  formatOf,
  type TitleValidation,
  uniqueTitle,
  validateTitle,
} from '@/features/notes/noteRules'
import { copyOf, takenNames } from '@/features/notes/displayName'
import type { LocalFileLink, Note, NoteFormat } from '@/types/note'
import { folderIdOf, noteMoveError, byId, type FolderResult } from '@/features/folders/folderRules'
import { liveFolders, linkFolderChain } from './foldersRepository'
import { enqueue } from './syncQueueRepository'

export type Clock = () => number

/**
 * Local changes to notes (deleting a folder also moves its notes: see
 * foldersRepository). Every change persists the note and its
 * sync intent in a single transaction (see docs/ARCHITECTURE.md §2).
 */
export function createNotesRepository(database: DrivePadDatabase, now: Clock = Date.now) {
  const rw = <T>(fn: () => Promise<T>) =>
    database.transaction('rw', [database.notes, database.syncQueue, database.noteRevisions, database.folders], fn)

  async function activeTitles(excludeId?: string): Promise<string[]> {
    const notes = await database.notes.filter((n) => n.deletedAt === null).toArray()
    return notes.filter((n) => n.id !== excludeId).map((n) => n.title)
  }

  return {
    /** Active (non-deleted) notes, most recently updated first. */
    async listActive(): Promise<Note[]> {
      const notes = await database.notes
        .orderBy('updatedAt')
        .reverse()
        .filter((n) => n.deletedAt === null)
        .toArray()
      return notes
    },

    get(id: string): Promise<Note | undefined> {
      return database.notes.get(id)
    },

    activeTitles,

    /**
     * `accountId`: the connected account the note is created under (null = local only).
     * `folderId`: only when the user asked for a note in that folder. Then, like a subfolder, it
     * belongs to the folder's account; if the folder is gone meanwhile, it goes to the root.
     */
    async create(
      input: {
        title?: string
        content?: string
        accountId?: string | null
        format?: NoteFormat
        folderId?: string | null
        newFileExtension?: string
        /** Stays with `accountId` even in a folder of an account: a copy of a local-only note is never sent to Drive by itself. */
        keepAccount?: boolean
        /** The file of this device the note is opened from. */
        localFile?: LocalFileLink
      } = {},
    ): Promise<Note> {
      return rw(async () => {
        const timestamp = now()
        const format = input.format ?? DEFAULT_FORMAT
        const title = uniqueTitle(input.title ?? DEFAULT_TITLE, takenNames(await activeTitles()), format)
        const folder = input.folderId ? (await liveFolders(database)).find((f) => f.id === input.folderId) : undefined
        const note: Note = {
          id: crypto.randomUUID(),
          title,
          content: input.content ?? '',
          format,
          ...(input.newFileExtension === undefined ? {} : { newFileExtension: input.newFileExtension }),
          createdAt: timestamp,
          updatedAt: timestamp,
          deletedAt: null,
          accountId: folder && !input.keepAccount ? folder.accountId : (input.accountId ?? null),
          driveFileId: null,
          folderId: folder?.id ?? null, // the root, unless asked otherwise
          syncStatus: 'pending',
          localVersion: 1,
          syncedVersion: 0,
          remoteMd5: null,
          remoteName: null,
          remoteVersion: null,
          remoteModifiedTime: null,
          syncedContentHash: null,
          syncedTitle: null,
          conflict: null,
          ...(input.localFile ? { localFile: input.localFile } : {}),
        }
        await database.notes.add(note)
        await enqueue(database, note.id, 'upsert', timestamp)
        return note
      })
    },

    /**
     * Saves new content. Returns the new localVersion, the current one if
     * nothing changed, or null if the note does not exist / was deleted.
     *
     * `baseContent` is the text the editor started from. If the stored text
     * changed meanwhile (sync, another tab), that text is kept as a recovery
     * copy before being replaced, never dropped silently.
     */
    async updateContent(id: string, content: string, baseContent?: string): Promise<number | null> {
      return rw(async () => {
        const note = await database.notes.get(id)
        if (!note || note.deletedAt !== null) return null
        if (note.content === content) return note.localVersion
        const timestamp = now()
        if (baseContent !== undefined && note.content !== baseContent) {
          await database.noteRevisions.add({
            noteId: id,
            accountId: note.accountId,
            title: note.title,
            content: note.content,
            format: formatOf(note),
            source: 'remote',
            reason: 'replaced-while-editing',
            createdAt: timestamp,
          })
        }
        const localVersion = note.localVersion + 1
        await database.notes.update(id, {
          content,
          updatedAt: timestamp,
          localVersion,
          syncStatus: note.syncStatus === 'conflict' ? 'conflict' : 'pending',
        })
        await enqueue(database, id, 'upsert', timestamp)
        return localVersion
      })
    },

    async rename(id: string, rawTitle: string): Promise<TitleValidation> {
      return rw(async () => {
        const note = await database.notes.get(id)
        if (!note || note.deletedAt !== null) {
          return { ok: false, error: 'A anotação não existe mais.' } as const
        }
        const result = validateTitle(rawTitle, await activeTitles(id), undefined, formatOf(note))
        if (!result.ok || result.title === note.title) return result
        const timestamp = now()
        await database.notes.update(id, {
          title: result.title,
          updatedAt: timestamp,
          localVersion: note.localVersion + 1,
          syncStatus: note.syncStatus === 'conflict' ? 'conflict' : 'pending',
        })
        await enqueue(database, id, 'upsert', timestamp)
        return result
      })
    },

    /**
     * A new, independent note with the same text, account and kind of file
     * (`nota.markdown` → `nota (cópia).markdown`), in the same folder. The original is
     * only read; nothing links the two (not even in Drive).
     */
    async duplicate(id: string): Promise<Note | null> {
      const source = await database.notes.get(id)
      if (!source || source.deletedAt !== null) return null
      return this.create({ ...copyOf(source), content: source.content, accountId: source.accountId, folderId: folderIdOf(source), keepAccount: true })
    },

    /** Logical deletion (tombstone). The content is kept until the deletion is synced. */
    async remove(id: string): Promise<boolean> {
      return rw(async () => {
        const note = await database.notes.get(id)
        if (!note || note.deletedAt !== null) return false
        const timestamp = now()
        await database.notes.update(id, {
          deletedAt: timestamp,
          localVersion: note.localVersion + 1,
          syncStatus: 'pending',
        })
        await enqueue(database, id, 'delete', timestamp)
        return true
      })
    },

    /** Undoes a deletion. Renames the note if its title was taken meanwhile. */
    async restore(id: string): Promise<Note | null> {
      return rw(async () => {
        const note = await database.notes.get(id)
        if (!note || note.deletedAt === null) return null
        const timestamp = now()
        // Its folder may have been deleted meanwhile: then it comes back in the root.
        const folder = folderIdOf(note)
        const folderId = folder !== null && (await liveFolders(database)).some((f) => f.id === folder) ? folder : null
        const title = uniqueTitle(note.title, await activeTitles(id), formatOf(note))
        const changes = {
          title,
          folderId,
          deletedAt: null,
          updatedAt: timestamp,
          localVersion: note.localVersion + 1,
          syncStatus: 'pending' as const,
        }
        await database.notes.update(id, changes)
        await enqueue(database, id, 'upsert', timestamp)
        return { ...note, ...changes }
      })
    },

    /**
     * Moves the note to a folder (null = root). Only its place changes: text,
     * dates and identity stay, and in Drive the same file changes parent.
     */
    async move(id: string, folderId: string | null): Promise<FolderResult<null>> {
      return rw(async () => {
        const note = await database.notes.get(id)
        if (!note || note.deletedAt !== null) return { ok: false, error: 'A anotação não existe mais.' } as const
        const error = noteMoveError(note, folderId, byId(await liveFolders(database)))
        if (error) return { ok: false, error } as const
        const timestamp = now()
        await linkFolderChain(database, folderId, note.accountId, timestamp)
        await database.notes.update(id, {
          folderId,
          localVersion: note.localVersion + 1,
          syncStatus: note.syncStatus === 'conflict' ? 'conflict' : 'pending',
        })
        await enqueue(database, id, 'upsert', timestamp)
        return { ok: true, value: null } as const
      })
    },

    /**
     * Records what the note's file on this device now has (null = no longer tied to one). Only this device knows
     * it: nothing to send, so the note's version and its place in the sync queue do not change.
     */
    async setLocalFile(id: string, link: LocalFileLink | null): Promise<boolean> {
      return rw(async () => {
        const note = await database.notes.get(id)
        if (!note || note.deletedAt !== null) return false
        await database.notes.update(id, { localFile: link ?? undefined })
        return true
      })
    },

    /** Active notes not linked to any account (candidates for an explicit link decision). */
    async listUnlinked(): Promise<Note[]> {
      const notes = await database.notes.filter((n) => n.deletedAt === null && n.accountId === null).toArray()
      return notes.sort((a, b) => b.updatedAt - a.updatedAt)
    },

    /**
     * Links local-only notes to an account, by explicit user choice. Notes that
     * are deleted or already linked (to any account) are left untouched: a link
     * never moves a note from one account to another. Returns how many were linked.
     */
    async linkToAccount(noteIds: readonly string[], accountId: string): Promise<number> {
      return rw(async () => {
        const timestamp = now()
        let linked = 0
        for (const id of noteIds) {
          const note = await database.notes.get(id)
          if (!note || note.deletedAt !== null || note.accountId !== null) continue
          // The folders it is in go along, or it would have no place in Drive. If they are another account's, it leaves them.
          const linkable = await linkFolderChain(database, folderIdOf(note), accountId, timestamp)
          await database.notes.update(id, { accountId, syncStatus: 'pending', ...(linkable ? {} : { folderId: null }) })
          await enqueue(database, id, 'upsert', timestamp)
          linked++
        }
        return linked
      })
    },
  }
}

export type NotesRepository = ReturnType<typeof createNotesRepository>

export const notesRepository = createNotesRepository(defaultDb)
