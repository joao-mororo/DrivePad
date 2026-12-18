import type { DrivePadDatabase } from '@/database/db'
import { copyOf, takenNames, titleWithSuffix } from '@/features/notes/displayName'
import { formatOf, identifyFile, uniqueTitle } from '@/features/notes/noteRules'
import { enqueue } from '@/services/storage/syncQueueRepository'
import type { Note, NoteConflict, NoteFormat, NoteRevision } from '@/types/note'
import { md5 } from '@/utils/md5'

/**
 * - `keep-local`: this device's version wins (for `deleted-remotely`: restore it in Drive;
 *   for `modified-after-delete`: confirm the deletion).
 * - `keep-remote`: Drive's version wins (for `deleted-remotely`: accept the deletion;
 *   for `modified-after-delete`: restore Drive's version here).
 * - `keep-both`: local wins and Drive's text becomes a separate note (`modified` only).
 * - `merge`: the user's combined text wins (`modified` only).
 */
export type ConflictChoice =
  | { type: 'keep-local' }
  | { type: 'keep-remote' }
  | { type: 'keep-both' }
  | { type: 'merge'; content: string }

export class ConflictResolutionError extends Error {}

/** Format of Drive's version: its file may have been renamed to another extension meanwhile. */
function remoteFormat(note: Note, conflict: NoteConflict): NoteFormat {
  return conflict.remoteName ? identifyFile({ name: conflict.remoteName }, note).format : formatOf(note)
}

/** Base fields pointing at the remote version seen in the conflict. */
function baseFromConflict(conflict: NoteConflict) {
  return {
    remoteMd5: conflict.remoteMd5,
    remoteName: conflict.remoteName,
    remoteVersion: conflict.remoteVersion,
    remoteModifiedTime: conflict.remoteModifiedTime,
    syncedContentHash: conflict.remoteContent !== null ? md5(conflict.remoteContent) : null,
    syncedTitle: conflict.remoteTitle,
  }
}

/**
 * Applies the user's decision on a conflict. The discarded version is always
 * saved in `noteRevisions` first; nothing is thrown away.
 */
export function createConflictResolver(database: DrivePadDatabase, now: () => number = Date.now) {
  const rw = <T>(fn: () => Promise<T>) =>
    database.transaction('rw', [database.notes, database.syncQueue, database.noteRevisions], fn)

  async function save(note: Note, source: 'local' | 'remote') {
    const c = note.conflict!
    const content = source === 'local' ? note.content : c.remoteContent
    if (content === null) return
    await database.noteRevisions.add({
      noteId: note.id,
      accountId: note.accountId,
      title: source === 'local' ? note.title : (c.remoteTitle ?? note.title),
      content,
      format: source === 'local' ? formatOf(note) : remoteFormat(note, c),
      source,
      reason: 'conflict-resolved',
      createdAt: now(),
    })
  }

  async function dropQueueItem(noteId: string) {
    const item = await database.syncQueue.where('noteId').equals(noteId).first()
    if (item?.id !== undefined && item.status !== 'processing') await database.syncQueue.delete(item.id)
  }

  /**
   * Drive's version was chosen, so there is nothing to send. Unless the file is no longer there
   * (the DrivePad folder was lost while the conflict waited): then it is sent to the new folder.
   */
  async function settleWithRemote(note: Note, localVersion: number) {
    if (note.driveFileId !== null) return dropQueueItem(note.id)
    await database.notes.update(note.id, { localVersion, syncedVersion: 0, syncStatus: 'pending' })
    await enqueue(database, note.id, 'upsert', now())
  }

  /** Returns the ID of the extra note created by `keep-both`, if any. */
  async function resolve(noteId: string, choice: ConflictChoice): Promise<string | null> {
    return rw(async () => {
      const note = await database.notes.get(noteId)
      if (!note?.conflict) throw new ConflictResolutionError('Esta anotação não tem conflito pendente.')
      const c = note.conflict
      const timestamp = now()
      const bump = { localVersion: note.localVersion + 1, updatedAt: timestamp, conflict: null }

      if (c.kind === 'modified') {
        if (choice.type === 'keep-remote') {
          await save(note, 'local')
          const localVersion = note.localVersion + 1
          await database.notes.update(noteId, {
            ...bump,
            ...baseFromConflict(c),
            title: c.remoteTitle ?? note.title,
            content: c.remoteContent ?? note.content,
            format: remoteFormat(note, c),
            syncedVersion: localVersion,
            syncStatus: 'synced',
          })
          await settleWithRemote(note, localVersion)
          return null
        }
        // keep-local, merge, keep-both: the local side is uploaded over the remote base.
        await save(note, 'remote')
        const content = choice.type === 'merge' ? choice.content : note.content
        if (choice.type === 'merge') await save(note, 'local')
        await database.notes.update(noteId, { ...bump, ...baseFromConflict(c), content, syncStatus: 'pending' })
        await enqueue(database, noteId, 'upsert', timestamp)

        if (choice.type !== 'keep-both' || c.remoteContent === null) return null
        const titles = (await database.notes.filter((n) => n.deletedAt === null).toArray()).map((n) => n.title)
        const named = copyOf({ title: c.remoteTitle ?? note.title, remoteName: c.remoteName, format: remoteFormat(note, c) }, '(Drive)')
        const copy: Note = {
          id: crypto.randomUUID(),
          title: uniqueTitle(named.title, takenNames(titles), named.format),
          content: c.remoteContent,
          format: named.format,
          newFileExtension: named.newFileExtension,
          createdAt: timestamp,
          updatedAt: timestamp,
          deletedAt: null,
          accountId: note.accountId,
          driveFileId: null,
          folderId: null,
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
        }
        await database.notes.add(copy)
        await enqueue(database, copy.id, 'upsert', timestamp)
        return copy.id
      }

      if (choice.type === 'merge' || choice.type === 'keep-both') {
        throw new ConflictResolutionError('Opção indisponível para este tipo de conflito.')
      }

      if (c.kind === 'deleted-remotely') {
        if (choice.type === 'keep-local') {
          // Restore in Drive: forget the old file; push finds it by note ID (untrashes) or creates it.
          await database.notes.update(noteId, {
            ...bump,
            driveFileId: null,
            remoteMd5: null,
            remoteName: null,
            remoteVersion: null,
            remoteModifiedTime: null,
            syncedContentHash: null,
            syncedTitle: null,
            syncStatus: 'pending',
          })
          await enqueue(database, noteId, 'upsert', timestamp)
        } else {
          await save(note, 'local')
          const localVersion = note.localVersion + 1
          await database.notes.update(noteId, {
            ...bump,
            deletedAt: timestamp,
            remoteVersion: c.remoteVersion ?? note.remoteVersion,
            syncedVersion: localVersion,
            syncStatus: 'synced',
          })
          await dropQueueItem(noteId)
        }
        return null
      }

      // modified-after-delete
      if (choice.type === 'keep-local') {
        // Confirm the deletion: the remote edit becomes the base, so push trashes it.
        await save(note, 'remote')
        await database.notes.update(noteId, { ...bump, ...baseFromConflict(c), syncStatus: 'pending' })
        await enqueue(database, noteId, 'delete', timestamp)
      } else {
        const localVersion = note.localVersion + 1
        await database.notes.update(noteId, {
          ...bump,
          ...baseFromConflict(c),
          deletedAt: null,
          title: c.remoteTitle ?? note.title,
          content: c.remoteContent ?? note.content,
          format: remoteFormat(note, c),
          syncedVersion: localVersion,
          syncStatus: 'synced',
        })
        await settleWithRemote(note, localVersion)
      }
      return null
    })
  }

  return {
    resolve,

    /** Recovery copies, newest first (optionally for one note). */
    async listRevisions(noteId?: string): Promise<NoteRevision[]> {
      const all = noteId
        ? await database.noteRevisions.where('noteId').equals(noteId).toArray()
        : await database.noteRevisions.toArray()
      return all.sort((a, b) => b.createdAt - a.createdAt)
    },

    /** Restores a recovery copy as a new note (never overwrites an existing one). */
    async restoreRevision(revisionId: number): Promise<Note> {
      return rw(async () => {
        const revision = await database.noteRevisions.get(revisionId)
        if (!revision) throw new ConflictResolutionError('Versão não encontrada.')
        const timestamp = now()
        const titles = (await database.notes.filter((n) => n.deletedAt === null).toArray()).map((n) => n.title)
        const note: Note = {
          id: crypto.randomUUID(),
          title: uniqueTitle(titleWithSuffix(revision.title, '(recuperada)'), takenNames(titles), revision.format ?? 'text'),
          content: revision.content,
          // Copies made before Markdown support have no format: they come back as the plain text they were.
          format: revision.format ?? 'text',
          createdAt: timestamp,
          updatedAt: timestamp,
          deletedAt: null,
          accountId: revision.accountId,
          driveFileId: null,
          folderId: null,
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
        }
        await database.notes.add(note)
        await enqueue(database, note.id, 'upsert', timestamp)
        return note
      })
    },
  }
}

export type ConflictResolver = ReturnType<typeof createConflictResolver>
