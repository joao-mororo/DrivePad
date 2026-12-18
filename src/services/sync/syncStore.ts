import type { DrivePadDatabase } from '@/database/db'
import { formatOf, identifyFile, recognizeMarkdown } from '@/features/notes/noteRules'
import { keepsAllText } from '@/features/notes/textLoss'
import { enqueue } from '@/services/storage/syncQueueRepository'
import type { DriveFile } from '@/types/google'
import type { Note, NoteConflict, NoteFormat, NoteRevision, SyncQueueItem, UnconfirmedUpload } from '@/types/note'
import { md5 } from '@/utils/md5'
import { createFolderStore } from './folderStore'

export const BACKOFF_BASE_MS = 5_000
export const BACKOFF_MAX_MS = 60 * 60_000
/** More than these in doubt for one note does not happen in practice: each needs a request cut off halfway. */
const MAX_UNCONFIRMED = 50

/** Exponential backoff with ±20% jitter, capped at one hour. */
export function backoffDelay(attempts: number, random: () => number = Math.random): number {
  const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1))
  return Math.round(delay * (0.8 + random() * 0.4))
}

/** What was sent to Drive: the note as it was when the operation started. */
export interface SentSnapshot {
  localVersion: number
  title: string
  content: string
  folderId: string | null
}

/** With a new base, nothing sent before it is in doubt any more. */
const SETTLED = { reservedDriveId: undefined, unconfirmed: undefined, unseen: undefined }

/** Base fields describing a remote file at sync time (docs/ARCHITECTURE.md §8.2). */
function remoteBase(remote: DriveFile) {
  return {
    driveFileId: remote.id,
    remoteMd5: remote.md5Checksum ?? null,
    remoteName: remote.name,
    remoteVersion: remote.version ?? null,
    remoteModifiedTime: remote.modifiedTime ?? null,
    ...SETTLED,
  }
}

/**
 * Every local write the sync engine makes. Each one is a transaction that
 * re-reads the note and gives up if the user changed it in the meantime
 * (`expectedVersion`), so sync can never overwrite fresh typing.
 */
export function createSyncStore(database: DrivePadDatabase, now: () => number = Date.now, random = Math.random) {
  const tables = [database.notes, database.syncQueue, database.noteRevisions, database.folders]
  const rw = <T>(fn: () => Promise<T>) => database.transaction('rw', tables, fn)
  const folders = createFolderStore(database, now)

  async function dropQueueItem(noteId: string, onlyIfIdle = true) {
    const item = await database.syncQueue.where('noteId').equals(noteId).first()
    if (item?.id !== undefined && (!onlyIfIdle || item.status !== 'processing')) await database.syncQueue.delete(item.id)
  }

  async function addRevision(revision: Omit<NoteRevision, 'id' | 'createdAt'>) {
    await database.noteRevisions.add({ ...revision, createdAt: now() })
  }

  /**
   * Before another text takes the place of the one this device sent: whoever wrote it may not have seen
   * this one (Drive has no conditional write), and there is no way to know. Kept unless nothing would be lost.
   */
  async function keepOverwritten(note: Note, next: string) {
    if (note.content === next || note.sentMd5 !== md5(note.content) || keepsAllText(note.content, next)) return
    const copies = await database.noteRevisions.where('noteId').equals(note.id).toArray()
    if (copies.some((r) => r.content === note.content)) return
    await addRevision({
      noteId: note.id,
      accountId: note.accountId,
      title: note.title,
      content: note.content,
      format: formatOf(note),
      source: 'local',
      reason: 'overwritten',
    })
  }

  return {
    folders,
    now,

    getNote: (id: string) => database.notes.get(id),

    /** All notes of an account, tombstones included. */
    notesForAccount: (accountId: string) => database.notes.where('accountId').equals(accountId).toArray(),

    // ---------------- Queue ----------------

    /** Items left `processing` by an interrupted run (closed tab, crash) become pending again. */
    async resetInterrupted(): Promise<number> {
      return database.syncQueue.where('status').equals('processing').modify({ status: 'pending' })
    },

    /** Queue items with nothing left to do anywhere (note gone, or a local-only note that was deleted). */
    async cleanupOrphans(): Promise<void> {
      await rw(async () => {
        for (const item of await database.syncQueue.toArray()) {
          if (item.entity === 'folder') {
            const folder = await database.folders.get(item.noteId)
            if ((!folder || folder.accountId === null) && item.id !== undefined) await database.syncQueue.delete(item.id)
            continue
          }
          const note = await database.notes.get(item.noteId)
          const orphan = !note || (note.accountId === null && note.deletedAt !== null && note.driveFileId === null)
          if (orphan && item.id !== undefined) await database.syncQueue.delete(item.id)
        }
      })
    },

    /**
     * Notes whose file is `.md` but that an earlier version recorded as plain
     * text become Markdown. Local metadata only: content, dates, versions and
     * queue stay as they are, so this never causes an upload. Returns how many
     * changed (none, once done).
     */
    async recognizeMarkdown(accountId: string): Promise<number> {
      return database.notes
        .where('accountId')
        .equals(accountId)
        .and((note) => recognizeMarkdown(note) !== null)
        .modify((note) => void Object.assign(note, recognizeMarkdown(note)))
    },

    /** Notes of this account that may be sent now, oldest change first. */
    async dueItems(accountId: string): Promise<SyncQueueItem[]> {
      const items = await database.syncQueue.orderBy('id').toArray()
      const due: SyncQueueItem[] = []
      for (const item of items) {
        if (item.entity === 'folder' || item.status === 'processing' || item.nextAttemptAt > now()) continue
        const note = await database.notes.get(item.noteId)
        if (note?.accountId === accountId) due.push(item)
      }
      return due
    },

    /** Persists the attempt *before* the remote call. */
    async markProcessing(itemId: number): Promise<void> {
      await database.transaction('rw', database.syncQueue, async () => {
        const item = await database.syncQueue.get(itemId)
        if (item) await database.syncQueue.update(itemId, { status: 'processing', retryCount: item.retryCount + 1, lastAttemptAt: now() })
      })
    },

    /**
     * Remote success confirmed: removes the item, unless the note changed while
     * it was being sent (then a new change is pending and the item stays).
     */
    async completeItem(itemId: number, noteId: string, sentVersion: number): Promise<void> {
      await rw(async () => {
        const item = await database.syncQueue.get(itemId)
        if (!item) return
        const note = await database.notes.get(noteId)
        if (item.status === 'processing' && (!note || note.localVersion <= sentVersion)) {
          await database.syncQueue.delete(itemId)
        } else if (item.status === 'processing') {
          await database.syncQueue.update(itemId, { status: 'pending', retryCount: 0, lastError: null, nextAttemptAt: now() })
        }
      })
    },

    async failItem(itemId: number, message: string): Promise<number> {
      return database.transaction('rw', database.syncQueue, async () => {
        const item = await database.syncQueue.get(itemId)
        if (!item) return now()
        const nextAttemptAt = now() + backoffDelay(item.retryCount, random)
        // A local change during the attempt already reset the item to pending: keep that.
        if (item.status === 'processing') await database.syncQueue.update(itemId, { status: 'failed', lastError: message, nextAttemptAt })
        return nextAttemptAt
      })
    },

    /**
     * Gives the item back (waiting on a conflict or on the next pull). With
     * `undoAttempt` the attempt counted by `markProcessing` is taken back: the
     * request never reached Drive in a usable way (no token), so it must not
     * lengthen a later backoff.
     */
    async releaseItem(itemId: number, message: string | null = null, options: { undoAttempt?: boolean } = {}): Promise<void> {
      await database.syncQueue
        .where('id')
        .equals(itemId)
        .and((i) => i.status === 'processing')
        .modify((item) => {
          item.status = 'pending'
          item.lastError = message
          if (options.undoAttempt) item.retryCount = Math.max(0, item.retryCount - 1)
        })
    },

    /** Removes an item that has nothing to do (already synced) without touching a running one. */
    async dropIfIdle(noteId: string): Promise<void> {
      await rw(() => dropQueueItem(noteId))
    },

    // ---------------- Notes ----------------

    /**
     * Recorded *before* a text is sent: if the answer is lost, this is what tells this device's own
     * upload from someone else's. Returns how to take it back, for when Drive refused the request.
     */
    async recordSending(noteId: string, upload: Omit<UnconfirmedUpload, 'at'>, reservedDriveId?: string): Promise<() => Promise<void>> {
      const sending: UnconfirmedUpload = { ...upload, at: now() }
      await database.notes
        .where('id')
        .equals(noteId)
        .modify((note) => {
          note.unconfirmed = [...(note.unconfirmed ?? []), sending].slice(-MAX_UNCONFIRMED)
          if (reservedDriveId) note.reservedDriveId = reservedDriveId
        })
      return async () => {
        await database.notes
          .where('id')
          .equals(noteId)
          .modify((note) => {
            note.unconfirmed = note.unconfirmed?.filter((u) => u.at !== sending.at)
          })
      }
    },

    /** Drive does not take this ID (its file was deleted forever): the next attempt uses another. */
    async dropReservation(noteId: string): Promise<void> {
      await database.notes.update(noteId, { reservedDriveId: undefined })
    },

    /**
     * An earlier upload did arrive: it becomes the base, as if its answer had not been lost. What was
     * changed since, here or in Drive, is then compared as usual. `upload` null: the file is this
     * note's, but there is no telling which text it was created with. Returns the note as it is now.
     */
    async confirmEarlierUpload(noteId: string, remote: DriveFile, upload: UnconfirmedUpload | null, location: string | null | undefined): Promise<Note | undefined> {
      return rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note) return undefined
        const unchanged = upload !== null && upload.md5 === remote.md5Checksum && upload.name === remote.name && upload.folderId === location && !remote.trashed
        const syncedVersion = Math.max(note.syncedVersion, upload?.localVersion ?? 0)
        await database.notes.update(noteId, {
          driveFileId: remote.id,
          remoteMd5: upload?.md5 ?? null,
          remoteName: upload?.name ?? null,
          remoteVersion: unchanged ? (remote.version ?? null) : null,
          remoteModifiedTime: unchanged ? (remote.modifiedTime ?? null) : null,
          syncedContentHash: upload?.md5 ?? null,
          syncedTitle: upload?.title ?? null,
          syncedFolderId: upload ? upload.folderId : (location ?? null),
          syncedVersion,
          syncStatus: note.localVersion <= syncedVersion ? 'synced' : 'pending',
          ...SETTLED,
          ...(upload ? { sentMd5: upload.md5 } : {}),
        })
        return database.notes.get(noteId)
      })
    },

    /**
     * Upload confirmed: the sent snapshot becomes the new base. `location` is
     * the folder the file is in now: if it is not the one sent, it was moved in
     * Drive meanwhile and the next pull deals with it. `created`: the file is new, and
     * counts as not seen (keeping its reservation and what was sent) until `fileSeen`.
     */
    async recordUploaded(noteId: string, sent: SentSnapshot, remote: DriveFile, location: string | null | undefined, created = false): Promise<void> {
      await rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note) return
        await database.notes.update(noteId, {
          ...remoteBase(remote),
          ...(created ? { reservedDriveId: note.reservedDriveId, unconfirmed: note.unconfirmed, unseen: { since: now(), checks: 0, nextCheckAt: 0 } } : {}),
          syncedContentHash: md5(sent.content),
          sentMd5: md5(sent.content),
          syncedTitle: sent.title,
          ...(location === sent.folderId ? { syncedFolderId: location } : {}),
          syncedVersion: Math.max(note.syncedVersion, sent.localVersion),
          syncStatus: note.syncStatus === 'conflict' ? 'conflict' : note.localVersion <= sent.localVersion ? 'synced' : 'pending',
        })
      })
    },

    /** Drive showed the new file: from now on, not finding it means that it is gone. */
    async fileSeen(noteId: string): Promise<Note | undefined> {
      await database.notes.update(noteId, SETTLED)
      return database.notes.get(noteId)
    },

    /** Still not shown. Returns when to look again: each time later, as after a failure. */
    async fileNotSeen(noteId: string): Promise<number> {
      let nextCheckAt = now()
      await database.notes
        .where('id')
        .equals(noteId)
        .modify((note) => {
          if (!note.unseen) return
          const checks = note.unseen.checks + 1
          nextCheckAt += backoffDelay(checks, random)
          note.unseen = { ...note.unseen, checks, nextCheckAt }
        })
      return nextCheckAt
    },

    /** Remote deletion confirmed (trashed, or already gone). The tombstone stays. */
    async recordDeleted(noteId: string, sentVersion: number, remote: DriveFile | null): Promise<void> {
      await rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note) return
        await database.notes.update(noteId, {
          ...(remote ? { remoteVersion: remote.version ?? null, remoteModifiedTime: remote.modifiedTime ?? null } : {}),
          syncedVersion: Math.max(note.syncedVersion, sentVersion),
          syncStatus: note.localVersion <= sentVersion ? 'synced' : 'pending',
        })
      })
    },

    /** A note that exists only in Drive: create it locally, linked to the account. */
    async createFromRemote(
      accountId: string,
      noteId: string,
      remote: DriveFile,
      content: string,
      location: string | null,
    ): Promise<boolean> {
      return rw(async () => {
        if (await database.notes.get(noteId)) return false
        const timestamp = now()
        const { title, format } = identifyFile(remote)
        await database.notes.add({
          id: noteId,
          title,
          content,
          format,
          createdAt: Date.parse(remote.createdTime) || timestamp,
          updatedAt: Date.parse(remote.modifiedTime ?? '') || timestamp,
          deletedAt: null,
          accountId,
          folderId: location,
          syncedFolderId: location,
          ...remoteBase(remote),
          syncStatus: 'synced',
          localVersion: 1,
          syncedVersion: 1,
          syncedContentHash: md5(content),
          syncedTitle: title,
          conflict: null,
        })
        return true
      })
    },

    /**
     * Applies remote content/title/folder to a note with no local changes (also
     * revives a synced tombstone restored elsewhere). Gives up if the note
     * changed since `expectedVersion`.
     */
    async applyRemote(
      noteId: string,
      expectedVersion: number,
      next: { title: string; content: string; format?: NoteFormat; folderId?: string | null; keepDate?: boolean },
      remote: DriveFile,
    ): Promise<boolean> {
      return rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note || note.localVersion !== expectedVersion) return false
        await keepOverwritten(note, next.content)
        const localVersion = note.localVersion + 1
        await database.notes.update(noteId, {
          title: next.title,
          content: next.content,
          ...(next.format ? { format: next.format } : {}),
          ...(next.folderId !== undefined ? { folderId: next.folderId, syncedFolderId: next.folderId } : {}),
          deletedAt: null,
          // Moving a note is not editing it.
          ...(next.keepDate ? {} : { updatedAt: Date.parse(remote.modifiedTime ?? '') || now() }),
          ...remoteBase(remote),
          localVersion,
          syncedVersion: localVersion,
          syncedContentHash: md5(next.content),
          syncedTitle: next.title,
          syncStatus: 'synced',
          conflict: null,
        })
        await dropQueueItem(noteId)
        return true
      })
    },

    /**
     * Both sides changed but without a content conflict: keep the merged
     * values locally and move the base to the current remote. The note stays
     * pending so the merge is uploaded.
     */
    async mergeRemote(
      noteId: string,
      expectedVersion: number,
      next: { title: string; content: string; format?: NoteFormat; folderId: string | null },
      remote: DriveFile,
      remoteContent: string | null,
      location: string | null | undefined,
    ): Promise<boolean> {
      return rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note || note.localVersion !== expectedVersion) return false
        await keepOverwritten(note, next.content)
        const changed = next.content !== note.content || next.title !== note.title
        await database.notes.update(noteId, {
          title: next.title,
          content: next.content,
          ...(next.format ? { format: next.format } : {}),
          ...remoteBase(remote),
          syncedContentHash: remoteContent !== null ? md5(remoteContent) : note.syncedContentHash,
          folderId: next.folderId,
          ...(location !== undefined ? { syncedFolderId: location } : {}),
          syncedTitle: identifyFile(remote, note).title,
          ...(changed ? { localVersion: note.localVersion + 1, updatedAt: now() } : {}),
          syncStatus: 'pending',
        })
        await enqueue(database, noteId, 'upsert', now())
        return true
      })
    },

    /** The file was trashed or removed in Drive and the note had no local changes. */
    async applyRemoteDeletion(noteId: string, expectedVersion: number, remote: DriveFile | null): Promise<boolean> {
      return rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note || note.localVersion !== expectedVersion || note.deletedAt !== null) return false
        await addRevision({
          noteId,
          accountId: note.accountId,
          title: note.title,
          content: note.content,
          format: formatOf(note),
          source: 'local',
          reason: 'deleted-remotely',
        })
        const localVersion = note.localVersion + 1
        await database.notes.update(noteId, {
          deletedAt: now(),
          localVersion,
          syncedVersion: localVersion,
          syncStatus: 'synced',
          ...(remote ? { remoteVersion: remote.version ?? null, remoteModifiedTime: remote.modifiedTime ?? null } : {}),
        })
        await dropQueueItem(noteId)
        return true
      })
    },

    /** Deleted on both sides: nothing left to do. */
    async finalizeBothDeleted(noteId: string, remote: DriveFile | null): Promise<void> {
      await rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note || note.deletedAt === null) return
        await database.notes.update(noteId, {
          syncedVersion: note.localVersion,
          syncStatus: 'synced',
          ...(remote ? { remoteVersion: remote.version ?? null } : {}),
        })
        await dropQueueItem(noteId)
      })
    },

    /** The note has a file in Drive, found by its ID, that this device had no record of. */
    async adoptFile(noteId: string, driveFileId: string): Promise<void> {
      await rw(async () => {
        const note = await database.notes.get(noteId)
        if (note?.driveFileId === null) await database.notes.update(noteId, { driveFileId })
      })
    },

    /** A text in Drive that is about to be replaced by what the user chose to keep. */
    async keepRemoteCopy(noteId: string, remote: DriveFile, content: string, reason: NoteRevision['reason'] = 'conflict-resolved'): Promise<void> {
      await rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note) return
        const { title, format } = identifyFile(remote, note)
        await addRevision({ noteId, accountId: note.accountId, title, content, format, source: 'remote', reason })
      })
    },

    /** Concurrent change: keep both versions (note.conflict + recovery copies). */
    async raiseConflict(
      noteId: string,
      expectedVersion: number,
      conflict: Omit<NoteConflict, 'detectedAt'>,
    ): Promise<boolean> {
      return rw(async () => {
        const note = await database.notes.get(noteId)
        if (!note || note.localVersion !== expectedVersion) return false
        await addRevision({
          noteId,
          accountId: note.accountId,
          title: note.title,
          content: note.content,
          format: formatOf(note),
          source: 'local',
          reason: 'conflict-detected',
        })
        if (conflict.remoteContent !== null) {
          await addRevision({
            noteId,
            accountId: note.accountId,
            title: conflict.remoteTitle ?? note.title,
            content: conflict.remoteContent,
            format: conflict.remoteName ? identifyFile({ name: conflict.remoteName }, note).format : formatOf(note),
            source: 'remote',
            reason: 'conflict-detected',
          })
        }
        await database.notes.update(noteId, { conflict: { ...conflict, detectedAt: now() }, syncStatus: 'conflict', ...SETTLED })
        return true
      })
    },

    /**
     * The account's folder is gone (deleted by the user). Nothing is deleted
     * locally: live notes are re-uploaded to the new folder, and tombstones
     * have nothing left to delete. `remoteMd5` stays: it tells whether a file
     * already in the new folder is what this device knew (see `pushUpsert`).
     * The loss is marked as dealt with in the same transaction.
     */
    async relinkAfterFolderLoss(accountId: string): Promise<void> {
      await database.transaction('rw', [...tables, database.driveAccounts], async () => {
        const timestamp = now()
        await database.driveAccounts.update(accountId, { lostFolderId: null })
        await folders.forgetRemote(accountId)
        for (const note of await database.notes.where('accountId').equals(accountId).toArray()) {
          const reset = {
            driveFileId: null,
            // That file went with the folder. The texts in doubt stay: another device may bring them to the new one.
            reservedDriveId: undefined,
            unseen: undefined,
            remoteName: null,
            remoteVersion: null,
            remoteModifiedTime: null,
            syncedContentHash: null,
            syncedTitle: null,
            syncedFolderId: null,
          }
          if (note.deletedAt !== null) {
            await database.notes.update(note.id, {
              ...reset,
              // Deleted here and changed in Drive: still for the user to decide.
              ...(note.syncStatus === 'conflict' ? {} : { syncedVersion: note.localVersion, syncStatus: 'synced' }),
            })
            await dropQueueItem(note.id, false)
          } else {
            await database.notes.update(note.id, {
              ...reset,
              syncedVersion: 0,
              syncStatus: note.syncStatus === 'conflict' ? 'conflict' : 'pending',
            })
            await enqueue(database, note.id, 'upsert', timestamp)
          }
        }
      })
    },
  }
}

export type SyncStore = ReturnType<typeof createSyncStore>
