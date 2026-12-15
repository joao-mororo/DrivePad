import { formatOf, identifyFile, MARKDOWN_MIME_TYPE, toFileName } from '@/features/notes/noteRules'
import { AppFolderError, createAppFolderService } from '@/services/google/appFolder'
import { NOTE_ID_KEY, NOTE_MIME_TYPE, type DriveApi, type NoteFileChanges } from '@/services/google/driveClient'
import { authLossOf, DriveApiError, type AuthLossReason } from '@/services/google/driveErrors'
import type { AccountsRepository } from '@/services/storage/accountsRepository'
import type { DriveFile } from '@/types/google'
import type { Note } from '@/types/note'
import { memoryLock, type WithLock } from '@/utils/lock'
import { md5 } from '@/utils/md5'
import type { SentSnapshot, SyncStore } from './syncStore'

export type SyncRunStatus = 'ok' | 'needs-auth' | 'offline' | 'error' | 'cancelled' | 'busy'

export interface SyncRunResult {
  status: SyncRunStatus
  uploaded: number
  downloaded: number
  deleted: number
  conflicts: number
  /** Operations that failed and will be retried (with backoff). */
  failed: number
  /** Earliest time a failed operation may be retried. */
  retryAt: number | null
  message: string | null
  /** With `needs-auth`: why the token is unusable. */
  authReason?: AuthLossReason
}

export const SYNC_LOCK = 'drivepad:sync'

class Cancelled extends Error {}

type PushOutcome = 'done' | 'conflict' | 'deferred'

interface Deps {
  drive: DriveApi
  store: SyncStore
  accounts: AccountsRepository
  /** One sync run at a time across tabs (Web Locks in the app). */
  withLock?: WithLock
}

const isNoteFile = (f: DriveFile) => typeof f.appProperties?.[NOTE_ID_KEY] === 'string'

/** Errors that mean "stop this run and try later" rather than "this one operation is bad". */
function isRunFatal(error: unknown): boolean {
  if (authLossOf(error) || error instanceof AppFolderError) return true
  return error instanceof DriveApiError && error.retryable
}

/** Only a lost token means `needs-auth`: network, quota and server failures never do. */
function statusFor(error: unknown): SyncRunStatus {
  if (error instanceof Cancelled) return 'cancelled'
  if (authLossOf(error)) return 'needs-auth'
  if (error instanceof AppFolderError || error instanceof DriveApiError) return error.kind === 'network' ? 'offline' : 'error'
  return 'error'
}

const AUTH_MESSAGES: Record<AuthLossReason, string> = {
  'no-token': 'Autorização do Google necessária.',
  expired: 'A autorização do Google expirou.',
  rejected: 'O Google não aceitou mais a autorização.',
  scope: 'O DrivePad não tem mais permissão de acesso ao Google Drive.',
}

function messageFor(error: unknown): string {
  const lost = authLossOf(error)
  if (lost) return AUTH_MESSAGES[lost]
  if (error instanceof AppFolderError) return error.message
  if (error instanceof DriveApiError) {
    if (error.kind === 'network') return 'Sem conexão com o Google Drive.'
    if (error.kind === 'rate-limit' || error.kind === 'server') return 'O Google Drive está indisponível no momento.'
    if (error.kind === 'storage-quota') return 'O armazenamento do Google Drive está cheio.'
    if (error.kind === 'permission') return 'O Google Drive recusou a operação.'
  }
  return 'Erro inesperado na sincronização.'
}

/**
 * Bidirectional sync of one account's notes with its DrivePad folder
 * (docs/ARCHITECTURE.md §8). Independent of the UI: it only talks to the
 * local store and to Drive.
 */
export function createSyncEngine({ drive, store, accounts, withLock = memoryLock }: Deps) {
  const folders = createAppFolderService({ drive, accounts, withLock })

  async function run(accountId: string, shouldContinue: () => boolean = () => true): Promise<SyncRunResult> {
    const result: SyncRunResult = {
      status: 'ok',
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      failed: 0,
      retryAt: null,
      message: null,
    }
    const guard = () => {
      if (!shouldContinue()) throw new Cancelled()
    }

    // ---------- Pull ----------

    async function pull(folderId: string) {
      const files = (await drive.listFolderFiles(folderId)).filter(isNoteFile)
      const byNote = new Map<string, DriveFile[]>()
      for (const file of files) {
        const noteId = file.appProperties![NOTE_ID_KEY]
        byNote.set(noteId, [...(byNote.get(noteId) ?? []), file])
      }
      const listedIds = new Set(files.map((f) => f.id))

      for (const [noteId, candidates] of byNote) {
        guard()
        const note = await store.getNote(noteId)
        // The file we already know wins; otherwise a live one; otherwise any.
        const remote =
          candidates.find((f) => f.id === note?.driveFileId) ?? candidates.find((f) => !f.trashed) ?? candidates[0]
        if (!note) {
          if (!remote.trashed) {
            const content = await drive.downloadContent(remote.id)
            if (await store.createFromRemote(accountId, noteId, remote, content)) result.downloaded++
          }
          continue
        }
        // Isolation: a note linked to another account (or local-only) is never touched from here.
        if (note.accountId !== accountId) continue
        // Never uploaded yet: push adopts the file (idempotent create).
        if (note.driveFileId === null) continue
        await reconcile(note, remote)
      }

      // Files we know that are no longer in the folder: deleted forever, moved out, or access lost.
      for (const note of await store.notesForAccount(accountId)) {
        guard()
        const settledTombstone = note.deletedAt !== null && note.localVersion <= note.syncedVersion
        if (note.driveFileId && !listedIds.has(note.driveFileId) && note.syncStatus !== 'conflict' && !settledTombstone) {
          await reconcileMissing(note)
        }
      }
    }

    async function reconcile(note: Note, remote: DriveFile) {
      if (note.syncStatus === 'conflict') return // waiting for the user
      if (remote.version !== undefined && remote.version === note.remoteVersion) return // untouched since our last sync

      const unsynced = note.localVersion > note.syncedVersion
      const localDeleted = note.deletedAt !== null
      const remoteContentChanged = (remote.md5Checksum ?? null) !== note.remoteMd5
      const remoteNameChanged = remote.name !== note.remoteName

      if (remote.trashed) {
        if (localDeleted) {
          await store.finalizeBothDeleted(note.id, remote)
        } else if (!unsynced) {
          if (await store.applyRemoteDeletion(note.id, note.localVersion, remote)) result.deleted++
        } else {
          await conflict(note, 'deleted-remotely', remote, null)
        }
        return
      }
      if (localDeleted) {
        if (unsynced) {
          // Deleted here (maybe offline) while changed in Drive: the user decides.
          if (remoteContentChanged) await conflict(note, 'modified-after-delete', remote, await drive.downloadContent(remote.id))
          return // unchanged or only renamed remotely: push trashes it as planned
        }
        // A synced tombstone whose file is alive again (even with the same text):
        // it was restored on another device.
        const content = remoteContentChanged ? await drive.downloadContent(remote.id) : note.content
        if (await store.applyRemote(note.id, note.localVersion, { ...identifyFile(remote, note), content }, remote)) {
          result.downloaded++
        }
        return
      }

      if (!remoteContentChanged && !remoteNameChanged) return // e.g. moved between DrivePad folders

      if (!unsynced) {
        const content = remoteContentChanged ? await drive.downloadContent(remote.id) : note.content
        const identity = remoteNameChanged ? identifyFile(remote, note) : { title: note.title }
        if (await store.applyRemote(note.id, note.localVersion, { ...identity, content }, remote)) result.downloaded++
        return
      }

      // Changed on both sides: three-way, field by field.
      const localContentChanged = note.syncedContentHash === null || md5(note.content) !== note.syncedContentHash
      let content = note.content
      let remoteContent: string | null = null
      if (remoteContentChanged) {
        remoteContent = await drive.downloadContent(remote.id)
        if (!localContentChanged) content = remoteContent
        else if (remoteContent !== note.content) {
          await conflict(note, 'modified', remote, remoteContent)
          return
        }
      }
      const localTitleChanged = note.title !== note.syncedTitle
      // The format follows the file's extension even when the local title wins.
      const renamed = remoteNameChanged ? identifyFile(remote, note) : null
      const title = renamed && !localTitleChanged ? renamed.title : note.title
      await store.mergeRemote(note.id, note.localVersion, { title, content, format: renamed?.format }, remote, remoteContent)
      if (remoteContent !== null && !localContentChanged) result.downloaded++
    }

    async function reconcileMissing(note: Note) {
      const unsynced = note.localVersion > note.syncedVersion
      if (note.deletedAt !== null) await store.finalizeBothDeleted(note.id, null)
      else if (!unsynced) {
        if (await store.applyRemoteDeletion(note.id, note.localVersion, null)) result.deleted++
      } else await conflict(note, 'deleted-remotely', null, null)
    }

    async function conflict(
      note: Note,
      kind: 'modified' | 'deleted-remotely' | 'modified-after-delete',
      remote: DriveFile | null,
      remoteContent: string | null,
    ) {
      const raised = await store.raiseConflict(note.id, note.localVersion, {
        kind,
        remoteTitle: remote ? identifyFile(remote, note).title : null,
        remoteContent,
        remoteMd5: remote?.md5Checksum ?? null,
        remoteName: remote?.name ?? null,
        remoteVersion: remote?.version ?? null,
        remoteModifiedTime: remote?.modifiedTime ?? null,
      })
      if (raised) result.conflicts++
    }

    // ---------- Push ----------

    async function push(folderId: string) {
      for (const item of await store.dueItems(accountId)) {
        guard()
        const note = await store.getNote(item.noteId)
        if (!note) continue // cleaned up on the next run
        if (note.syncStatus === 'conflict') continue
        const done = note.localVersion <= note.syncedVersion && (note.driveFileId !== null || note.deletedAt !== null)
        if (done) {
          await store.dropIfIdle(note.id)
          continue
        }

        await store.markProcessing(item.id!)
        const sent: SentSnapshot = { localVersion: note.localVersion, title: note.title, content: note.content }
        try {
          const outcome = note.deletedAt !== null ? await pushDelete(note, folderId) : await pushUpsert(note, sent, folderId)
          if (outcome === 'done') await store.completeItem(item.id!, note.id, sent.localVersion)
          else await store.releaseItem(item.id!)
        } catch (error) {
          if (authLossOf(error)) {
            // Not a failed attempt: the operation waits, untouched, for a new token.
            await store.releaseItem(item.id!, 'Autorização necessária', { undoAttempt: true })
            throw error
          }
          result.failed++
          const retryAt = await store.failItem(item.id!, error instanceof Error ? error.message : String(error))
          result.retryAt = result.retryAt === null ? retryAt : Math.min(result.retryAt, retryAt)
          if (isRunFatal(error)) throw error
          console.error('Sync operation failed; will retry', error)
        }
      }
    }

    async function pushUpsert(note: Note, sent: SentSnapshot, folderId: string): Promise<PushOutcome> {
      const nameOver = (existing: string | null) => toFileName({ title: sent.title, remoteName: existing, format: note.format })
      const name = nameOver(note.remoteName)
      const mimeType = formatOf(note) === 'markdown' ? MARKDOWN_MIME_TYPE : NOTE_MIME_TYPE

      if (note.driveFileId === null) {
        // Idempotent create: a previous attempt may have created the file and lost the response.
        const orphan = await drive.findNoteFile(folderId, note.id)
        const file = orphan
          ? await drive.updateNoteFile(orphan.id, {
              name: nameOver(orphan.name),
              mimeType,
              content: sent.content,
              ...(orphan.trashed ? { trashed: false } : {}),
            })
          : await drive.createNoteFile(folderId, { noteId: note.id, name, mimeType, content: sent.content })
        await store.recordUploaded(note.id, sent, file)
        result.uploaded++
        return 'done'
      }

      const remote = await drive.getFile(note.driveFileId)
      if (!remote || !remote.parents?.includes(folderId)) {
        await conflict(note, 'deleted-remotely', null, null)
        return 'conflict'
      }
      if (remote.trashed) {
        // Trashed by us (deleted, synced, then restored here) and untouched since: bring it back.
        if (remote.version === note.remoteVersion) {
          const file = await drive.updateNoteFile(remote.id, { trashed: false, name, content: sent.content })
          await store.recordUploaded(note.id, sent, file)
          result.uploaded++
          return 'done'
        }
        await conflict(note, 'deleted-remotely', remote, null)
        return 'conflict'
      }
      if ((remote.md5Checksum ?? null) !== note.remoteMd5) {
        // Changed in Drive since the base (another device, or our own upload whose response was lost).
        const remoteContent = await drive.downloadContent(remote.id)
        if (remoteContent === sent.content) {
          const file = remote.name === name ? remote : await drive.updateNoteFile(remote.id, { name })
          await store.recordUploaded(note.id, sent, file)
          return 'done'
        }
        const localContentChanged = note.syncedContentHash === null || md5(sent.content) !== note.syncedContentHash
        if (!localContentChanged) return 'deferred' // only the title changed here: the next pull applies the remote text
        await conflict(note, 'modified', remote, remoteContent)
        return 'conflict'
      }

      const changes: NoteFileChanges = {}
      if (md5(sent.content) !== remote.md5Checksum) {
        changes.content = sent.content
        if (mimeType === MARKDOWN_MIME_TYPE) changes.mimeType = mimeType
      }
      const localRenamed = sent.title !== note.syncedTitle
      // Only a rename made here changes the file's name: an edit never "fixes" the name of an existing document.
      if (name !== remote.name && localRenamed) changes.name = name
      const file = Object.keys(changes).length > 0 ? await drive.updateNoteFile(remote.id, changes) : remote
      await store.recordUploaded(note.id, sent, file)
      if (file !== remote) result.uploaded++
      return 'done'
    }

    async function pushDelete(note: Note, folderId: string): Promise<PushOutcome> {
      if (note.driveFileId === null) {
        // Never confirmed in Drive, but an interrupted create may have left a file.
        const orphan = await drive.findNoteFile(folderId, note.id)
        const file = orphan && !orphan.trashed ? await drive.updateNoteFile(orphan.id, { trashed: true }) : null
        await store.recordDeleted(note.id, note.localVersion, file)
        return 'done'
      }
      const remote = await drive.getFile(note.driveFileId)
      if (!remote || remote.trashed || !remote.parents?.includes(folderId)) {
        await store.recordDeleted(note.id, note.localVersion, remote)
        return 'done'
      }
      if ((remote.md5Checksum ?? null) !== note.remoteMd5) {
        await conflict(note, 'modified-after-delete', remote, await drive.downloadContent(remote.id))
        return 'conflict'
      }
      const file = await drive.updateNoteFile(remote.id, { trashed: true })
      await store.recordDeleted(note.id, note.localVersion, file)
      result.deleted++
      return 'done'
    }

    // ---------- Duplicate folders ----------

    async function mergeDuplicate(duplicateId: string, folderId: string) {
      for (const file of await drive.listFolderFiles(duplicateId)) {
        guard()
        if (file.trashed || !isNoteFile(file)) continue
        const existing = await drive.findNoteFile(folderId, file.appProperties![NOTE_ID_KEY])
        if (!existing) await drive.moveFile(file.id, duplicateId, folderId)
      }
      if ((await drive.listChildren(duplicateId, { pageSize: 1 })).length === 0) await drive.trash(duplicateId)
    }

    // ---------- Run ----------

    const locked = await withLock(SYNC_LOCK, async () => {
      try {
        await store.resetInterrupted()
        await store.cleanupOrphans()
        // Before anything is compared or sent: names and conflicts depend on the format.
        await store.recognizeMarkdown(accountId)
        guard()
        const folder = await folders.ensure(accountId)
        if (folder.lostFolderId) await store.relinkAfterFolderLoss(accountId)
        for (const duplicateId of folder.duplicateFolderIds) await mergeDuplicate(duplicateId, folder.folderId)
        guard()
        await pull(folder.folderId)
        guard()
        await push(folder.folderId)
        if (result.failed > 0) {
          result.status = 'error'
          result.message = 'Algumas alterações não foram enviadas. Nova tentativa em breve.'
        }
      } catch (error) {
        result.status = statusFor(error)
        result.message = error instanceof Cancelled ? null : messageFor(error)
        const lost = authLossOf(error)
        if (lost && result.status === 'needs-auth') result.authReason = lost
        if (!(error instanceof Cancelled)) console.warn('Sync run stopped:', error)
      }
      return result
    })
    return locked
  }

  return { run }
}

export type SyncEngine = ReturnType<typeof createSyncEngine>
