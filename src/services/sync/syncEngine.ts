import { folderIdOf, withDepth } from '@/features/folders/folderRules'
import { formatOf, identifyFile, MARKDOWN_MIME_TYPE, toFileName } from '@/features/notes/noteRules'
import { AppFolderError, createAppFolderService } from '@/services/google/appFolder'
import { FOLDER_ID_KEY, isAppFolder, isAssetsFolder, isReleased, isSubfolder, NOTE_ID_KEY, NOTE_MIME_TYPE, UNSEEN_MS, type DriveApi, type DriveMove, type FolderChanges, type NoteFileChanges } from '@/services/google/driveClient'
import { authLossOf, DriveApiError, type AuthLossReason } from '@/services/google/driveErrors'
import type { AccountsRepository } from '@/services/storage/accountsRepository'
import type { DriveFile } from '@/types/google'
import type { Note, SyncQueueItem, UnconfirmedUpload } from '@/types/note'
import { memoryLock, type WithLock } from '@/utils/lock'
import { md5 } from '@/utils/md5'
import { foldersWithNotesToRescue, isInsideTree, isOutdated, readRemoteTree, type RemoteTree } from './remoteTree'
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

/** How long a deletion waits for a file that may have been created: right after a lost answer, not finding it proves nothing. */
const DOUBT_MS = 10 * 60_000

/** Drive answered that it did not do it. Anything else (no answer, 5xx, 409) leaves that open. */
const wasRefused = (error: unknown) =>
  authLossOf(error) !== null || (error instanceof DriveApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 409)

class Cancelled extends Error {}

/** `blocked`: something else has to happen in Drive first; tried again after a backoff. */
type PushOutcome = 'done' | 'conflict' | 'deferred' | 'blocked'

interface Deps {
  drive: DriveApi
  store: SyncStore
  accounts: AccountsRepository
  /** One sync run at a time across tabs (Web Locks in the app). */
  withLock?: WithLock
  /** See createAppFolderService. */
  allowFolderCreation?: boolean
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
 * Bidirectional sync of one account's notes and folders with its DrivePad folder
 * (docs/ARCHITECTURE.md §8 and §10). Independent of the UI: it only talks to the
 * local store and to Drive.
 */
export function createSyncEngine({ drive, store, accounts, withLock = memoryLock, allowFolderCreation = true }: Deps) {
  const folders = createAppFolderService({ drive, accounts, withLock, allowCreate: allowFolderCreation })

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

    const tryAgainAt = (time: number) => {
      result.retryAt = result.retryAt === null ? time : Math.min(result.retryAt, time)
    }

    /** Created and confirmed, but not shown by Drive yet: not finding its file does not make it deleted. */
    const isUnseen = (note: Note) => note.unseen !== undefined && store.now() - note.unseen.since < UNSEEN_MS
    const seen = async (note: Note): Promise<Note> => (note.unseen ? ((await store.fileSeen(note.id)) ?? note) : note)

    /** Asked for right after it is created. An error here does not undo the creation: it stays as not seen. */
    async function isShown(fileId: string): Promise<boolean> {
      try {
        return (await drive.getFile(fileId)) !== null
      } catch {
        return false
      }
    }

    // ---------- Pull ----------

    /** Where things are in Drive; kept up to date as folders are created. */
    let tree: RemoteTree = { live: [], gone: new Set(), seen: new Set(), trashed: [], released: new Set(), places: new Map() }
    /** Drive files of notes with no file recorded here (an upload whose response was lost). */
    const unclaimed = new Map<string, DriveFile>()

    /** Local folder the file is in (null = root), or undefined if that place is not known. */
    const locate = (file: DriveFile) => tree.places.get(file.parents?.[0] ?? '')
    const isInside = (file: DriveFile) => isInsideTree(drive, tree, file.parents?.[0])

    /**
     * Called before taking anything that is not in Drive any more as deleted: the DrivePad folder itself
     * may have gone during this run. Then the run stops, and the next one starts by dealing with that.
     */
    async function assertRoot(rootId: string) {
      const root = await drive.getFile(rootId)
      if (!root || root.trashed || !isAppFolder(root)) throw new AppFolderError('not-found')
    }

    /** The DrivePad folder (this one or another) that a file is in, if any. Reads each folder above it. */
    async function appFolderOf(file: DriveFile): Promise<DriveFile | null> {
      const seen = new Set<string>()
      for (let at = file.parents?.[0]; at && !seen.has(at); ) {
        seen.add(at)
        const folder = await drive.getFile(at)
        if (!folder || isAppFolder(folder)) return folder
        at = folder.parents?.[0]
      }
      return null
    }

    /** Brings the hierarchy on this side up to date and returns every note file in it. */
    async function pullFolders(rootId: string): Promise<DriveFile[]> {
      for (let attempt = 0; ; attempt++) {
        const known = await store.folders.forAccount(accountId)
        tree = await readRemoteTree(drive, rootId, known, store.now())
        guard()
        const places = [...tree.places.keys(), ...tree.trashed.map((f) => f.file.id)]
        const files = (await drive.listFolderFiles(places)).filter(isNoteFile)
        guard()
        const deletedHere = new Set((await store.notesForAccount(accountId)).filter((n) => n.deletedAt !== null).map((n) => n.id))
        const rescue = attempt === 0 ? foldersWithNotesToRescue(tree, files, (noteId) => !deletedHere.has(noteId)) : []
        if (rescue.length > 0 || known.some((f) => f.deletedAt === null && tree.gone.has(f.id))) await assertRoot(rootId)
        if (rescue.length === 0) {
          await leaveReleased(files, rootId)
          await store.folders.applyRemote(accountId, tree.live, tree.gone, tree.seen)
          return files
        }
        // Deleting a folder never deletes notes: it comes back from the trash, and is let go of once
        // its notes are out. Recorded first, so that an interruption cannot bring it back for good.
        await store.folders.deleteAgain(accountId, rescue.filter((f) => f.id !== ''))
        for (const { file } of rescue) if (file.explicitlyTrashed) await drive.updateFolder(file.id, { trashed: false })
      }
    }

    /**
     * A note or folder put in a folder while that one was being deleted: it is
     * taken to the root in Drive too, because the user may remove the leftover
     * folder there. If it cannot be, it already counts as being in the root.
     */
    async function leaveReleased(files: DriveFile[], rootId: string) {
      const move = async (file: DriveFile, send: (move: DriveMove) => Promise<DriveFile>) => {
        const from = file.parents?.[0] ?? ''
        if (file.trashed || !tree.released.has(from)) return file
        guard()
        try {
          return await send({ from, to: rootId })
        } catch (error) {
          if (isRunFatal(error)) throw error
          console.warn('Could not take an item out of a deleted folder', error)
          return file
        }
      }
      for (const folder of tree.live) folder.file = await move(folder.file, (m) => drive.updateFolder(folder.file.id, { move: m }))
      for (const [i, file] of files.entries()) files[i] = await move(file, (m) => drive.updateNoteFile(file.id, { move: m }))
    }

    async function pull(rootId: string) {
      const files = await pullFolders(rootId)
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
        const listed =
          candidates.find((f) => f.id === (note?.driveFileId ?? note?.reservedDriveId)) ?? candidates.find((f) => !f.trashed) ?? candidates[0]
        // A listing can be older than what is already known here: then the file itself is read.
        const outdated = note !== undefined && listed.id === note.driveFileId && isOutdated(listed, note.remoteVersion)
        const remote = outdated ? await drive.getFile(listed.id) : listed
        if (!remote) continue
        if (!note) {
          if (!remote.trashed) {
            const content = await drive.downloadContent(remote.id)
            if (await store.createFromRemote(accountId, noteId, remote, content, locate(remote) ?? null)) result.downloaded++
          }
          continue
        }
        // Isolation: a note linked to another account (or local-only) is never touched from here.
        if (note.accountId !== accountId) continue
        // No answer ever came from its upload: unless the file is recognized as that one, push decides.
        if (note.driveFileId === null && !isOwnUpload(note, remote)) {
          unclaimed.set(noteId, remote)
          continue
        }
        await reconcile(note, remote)
      }

      // Files we know that were not listed: deleted forever, moved out, or access lost.
      const missing: Note[] = []
      for (const note of await store.notesForAccount(accountId)) {
        guard()
        const settledTombstone = note.deletedAt !== null && note.localVersion <= note.syncedVersion
        if (note.driveFileId && !listedIds.has(note.driveFileId) && note.syncStatus !== 'conflict' && !settledTombstone) {
          if (isUnseen(note) && note.unseen!.nextCheckAt > store.now()) tryAgainAt(note.unseen!.nextCheckAt)
          else if ((await reconcileUnlisted(note, rootId)) !== 'missing') continue
          else if (isUnseen(note)) tryAgainAt(await store.fileNotSeen(note.id))
          else missing.push(note)
        }
      }
      if (missing.length > 0) await assertRoot(rootId)
      for (const note of missing) await reconcileMissing(note)
      await store.folders.settleNotes(accountId)
    }

    /** Not seeing a file in the listing does not prove that it is gone: it is asked for by ID. */
    async function reconcileUnlisted(note: Note, rootId: string): Promise<'missing' | void> {
      const file = await drive.getFile(note.driveFileId!)
      if (!file) return 'missing'
      await seen(note)
      if (file.trashed && file.explicitlyTrashed !== false) return reconcile(note, file)
      if (!file.trashed) {
        if (locate(file) !== undefined) return reconcile(note, file)
        // In a folder created a moment ago, perhaps: then the next run finds it.
        if (await isInside(file)) return
      }
      const appFolder = await appFolderOf(file)
      // In the trash only because of its folder. If that is an earlier DrivePad folder (replaced by an older
      // version of the app, which left no record), the next run sends the notes again. Otherwise it sees both.
      if (file.trashed) {
        if (appFolder?.trashed && appFolder.id !== rootId) await accounts.setFolder(accountId, rootId, appFolder.id)
        return
      }
      // In another DrivePad folder: another device is bringing them together, or this one will.
      if (!appFolder) return 'missing'
    }

    /** The upload in doubt that the file shows, if any: the same text, and the same name if more than one has it. */
    function uploadIn(note: Note, remote: DriveFile): UnconfirmedUpload | null {
      const sent = note.unconfirmed ?? []
      let found = sent.filter((u) => u.md5 === remote.md5Checksum)
      // Created here and then changed by another device. Its first text is known if only one was ever sent.
      if (found.length === 0 && note.driveFileId === null && new Set(sent.map((u) => u.md5)).size === 1) found = sent
      return found.findLast((u) => u.name === remote.name) ?? found.at(-1) ?? null
    }

    /** The file was made by this note's own upload, or holds a text that it sent. */
    const isOwnUpload = (note: Note, remote: DriveFile) =>
      note.syncStatus !== 'conflict' &&
      ((note.driveFileId === null && remote.id === note.reservedDriveId) || (note.unconfirmed ?? []).some((u) => u.md5 === remote.md5Checksum))

    /** If an upload whose answer was lost did arrive, it becomes the base before anything is compared. */
    async function confirmEarlier(note: Note, remote: DriveFile): Promise<Note> {
      if (!isOwnUpload(note, remote)) return note
      if (note.driveFileId !== null && remote.md5Checksum === note.remoteMd5) return note // it did not arrive
      return (await store.confirmEarlierUpload(note.id, remote, uploadIn(note, remote), remote.trashed ? undefined : locate(remote))) ?? note
    }

    async function reconcile(current: Note, remote: DriveFile) {
      if (current.syncStatus === 'conflict') return // waiting for the user
      const note = await confirmEarlier(await seen(current), remote)
      const unsynced = note.localVersion > note.syncedVersion
      const localDeleted = note.deletedAt !== null
      const location = remote.trashed ? undefined : locate(remote)
      const base = note.syncedFolderId ?? null
      const remoteMoved = location !== undefined && location !== base
      // Taken as deleted because its file was out of reach, and the file is here after all.
      const isBack = localDeleted && !unsynced && !remote.trashed
      // Untouched since our last sync.
      if (remote.version !== undefined && remote.version === note.remoteVersion && !remoteMoved && !isBack) return

      const remoteContentChanged = (remote.md5Checksum ?? null) !== note.remoteMd5
      const remoteNameChanged = remote.name !== note.remoteName

      if (remote.trashed) {
        // Nobody deleted the note, only a folder it is in: the next run deals with that.
        if (!localDeleted && remote.explicitlyTrashed === false) return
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
          return // unchanged, renamed or moved remotely: push trashes it as planned
        }
        // A synced tombstone whose file is alive again (even with the same text):
        // it was restored on another device.
        const content = remoteContentChanged ? await drive.downloadContent(remote.id) : note.content
        const next = { ...identifyFile(remote, note), content, folderId: location }
        if (await store.applyRemote(note.id, note.localVersion, next, remote)) result.downloaded++
        return
      }

      if (!remoteContentChanged && !remoteNameChanged && !remoteMoved) return // only other metadata

      if (!unsynced) {
        const content = remoteContentChanged ? await drive.downloadContent(remote.id) : note.content
        const identity = remoteNameChanged ? identifyFile(remote, note) : { title: note.title }
        const next = { ...identity, content, folderId: location, keepDate: !remoteContentChanged && !remoteNameChanged }
        if (await store.applyRemote(note.id, note.localVersion, next, remote)) result.downloaded++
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
      // Moved on both sides: the move made here wins, and is sent.
      const folderId = remoteMoved && folderIdOf(note) === base ? location : folderIdOf(note)
      const merged = { title, content, format: renamed?.format, folderId }
      await store.mergeRemote(note.id, note.localVersion, merged, remote, remoteContent, location)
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

    /** Drive ID of a local folder, or null while it does not exist there. */
    async function driveIdOf(folderId: string | null, rootId: string): Promise<string | null> {
      if (folderId === null) return rootId
      const folder = await store.folders.get(folderId)
      return folder?.deletedAt === null ? folder.driveFolderId : null
    }

    /** Runs one queued operation, counted before it starts. Failures wait for a backoff; some stop the whole run. */
    async function attempt(item: SyncQueueItem, operation: () => Promise<PushOutcome>) {
      const retryLater = async (message: string) => {
        tryAgainAt(await store.failItem(item.id!, message))
      }
      await store.markProcessing(item.id!)
      try {
        const outcome = await operation()
        if (outcome === 'blocked') await retryLater('Aguardando outra alteração no Google Drive')
        else if (outcome !== 'done') await store.releaseItem(item.id!)
      } catch (error) {
        if (authLossOf(error)) {
          // Not a failed attempt: the operation waits, untouched, for a new token.
          await store.releaseItem(item.id!, 'Autorização necessária', { undoAttempt: true })
          throw error
        }
        result.failed++
        await retryLater(error instanceof Error ? error.message : String(error))
        if (isRunFatal(error)) throw error
        console.error('Sync operation failed; will retry', error)
      }
    }

    /** Folders first (parents before children), then notes, and only then folder deletions (innermost first). */
    async function push(rootId: string) {
      const due = new Map((await store.folders.dueItems(accountId)).map((i) => [i.noteId, i]))
      const folders = withDepth(await store.folders.forAccount(accountId)).map((row) => row.folder)
      for (const { id, parentId } of folders) {
        const item = due.get(id)
        if (item?.operation !== 'upsert') continue
        guard()
        // Without its parent in Drive it has nowhere to go: it waits for the parent's own turn.
        if ((await driveIdOf(parentId, rootId)) !== null) await attempt(item, () => pushFolder(id, rootId))
      }
      await pushNotes(rootId)
      for (const { id } of folders.reverse()) {
        const item = due.get(id)
        if (item?.operation !== 'delete') continue
        guard()
        await attempt(item, () => pushFolderDelete(id))
      }
    }

    async function pushFolder(id: string, rootId: string): Promise<PushOutcome> {
      const folder = await store.folders.get(id)
      const parent = folder && (await driveIdOf(folder.parentId, rootId))
      if (!folder || folder.deletedAt !== null || !parent) return 'deferred' // changed a moment ago: next run
      const sent = { name: folder.name, parentId: folder.parentId }
      const isNew = folder.driveFolderId === null

      let created = false
      let file: DriveFile | null = null
      if (folder.driveFolderId !== null) file = await drive.getFile(folder.driveFolderId)
      else {
        // Idempotent create: a previous attempt may have created it and lost the response.
        for (const found of await drive.findSubfolders(id)) if (!file && !found.trashed && (await isInside(found))) file = found
        if (!file) {
          file = await drive.createSubfolder(parent, { folderId: id, name: sent.name })
          created = true
        }
      }
      if (!file && folder.unseenSince !== undefined && store.now() - folder.unseenSince < UNSEEN_MS) return 'blocked'
      if (!file || file.trashed || !(await isInside(file))) return 'deferred' // removed in Drive: the next pull decides

      // Only what was changed here is sent.
      const changes: FolderChanges = {}
      if ((isNew || sent.name !== folder.syncedName) && file.name !== sent.name) changes.name = sent.name
      if ((isNew || sent.parentId !== folder.syncedParentId) && locate(file) !== sent.parentId) {
        changes.move = { from: file.parents![0], to: parent }
      }
      if (Object.keys(changes).length > 0) file = await drive.updateFolder(file.id, changes)
      tree.places.set(file.id, id)
      await store.folders.recordPushed(id, sent, file, locate(file) === sent.parentId, created)
      if (created && (await isShown(file.id))) await store.folders.folderSeen(id)
      return 'done'
    }

    /**
     * The folder itself is never trashed (see RELEASED_MARKER): DrivePad lets go
     * of it. Notes and subfolders still inside have to go out first.
     */
    async function pushFolderDelete(id: string): Promise<PushOutcome> {
      const folder = await store.folders.get(id)
      if (!folder || folder.deletedAt === null) return 'deferred'
      const files = new Map((await drive.findSubfolders(id)).map((f) => [f.id, f]))
      if (folder.driveFolderId !== null) {
        const current = await drive.getFile(folder.driveFolderId)
        if (!current && folder.unseenSince !== undefined && store.now() - folder.unseenSince < UNSEEN_MS) return 'blocked'
        if (current && isSubfolder(current)) files.set(current.id, current)
        else files.delete(folder.driveFolderId)
      }
      let last: DriveFile | null = null
      for (const file of files.values()) {
        if (file.trashed || !(await isInside(file))) continue
        if ((await drive.listChildren(file.id)).some((f) => isNoteFile(f) || isSubfolder(f))) return 'blocked'
        const released = await drive.releaseFolder(file.id)
        if (!last || file.id === folder.driveFolderId) last = released
      }
      await store.folders.recordDeleted(id, last)
      return 'done'
    }

    /** IDs to create files with, asked for together. */
    const spareIds: string[] = []
    let creations = 1

    /**
     * Sends a text, recorded before it leaves. If no answer comes, what was sent is remembered
     * and recognized later; if Drive refused it, there is nothing to remember.
     */
    async function send(note: Note, upload: Omit<UnconfirmedUpload, 'at'>, request: () => Promise<DriveFile>, reservedId?: string): Promise<DriveFile> {
      const takeBack = await store.recordSending(note.id, upload, reservedId)
      try {
        return await request()
      } catch (error) {
        if (wasRefused(error)) await takeBack()
        throw error
      }
    }

    async function pushNotes(rootId: string) {
      const due = await store.dueItems(accountId)
      creations = Math.min(100, Math.max(1, due.length))
      for (const item of due) {
        guard()
        const note = await store.getNote(item.noteId)
        if (!note) continue // cleaned up on the next run
        if (note.syncStatus === 'conflict') continue
        const done = note.localVersion <= note.syncedVersion && (note.driveFileId !== null || note.deletedAt !== null)
        if (done) {
          await store.dropIfIdle(note.id)
          continue
        }
        const folderId = folderIdOf(note)
        const destination = await driveIdOf(folderId, rootId)
        // Its folder is not in Drive yet: the note goes after it.
        if (note.deletedAt === null && destination === null) continue

        const sent: SentSnapshot = { localVersion: note.localVersion, title: note.title, content: note.content, folderId }
        await attempt(item, async () => {
          const outcome = note.deletedAt !== null ? await pushDelete(note, rootId) : await pushUpsert(note, sent, destination!)
          if (outcome === 'done') await store.completeItem(item.id!, note.id, sent.localVersion)
          return outcome
        })
      }
    }

    /** A file left by an interrupted create: in the folder where it should be, or anywhere else in DrivePad. */
    async function findOrphan({ id: noteId, reservedDriveId }: Note, folderId: string): Promise<DriveFile | null> {
      // By its ID first: searches may take a while to show a new file.
      const reserved = reservedDriveId ? await drive.getFile(reservedDriveId) : null
      if (reserved) return reserved
      const here = await drive.findNoteFile(folderId, noteId)
      if (here && !here.trashed) return here
      const elsewhere = unclaimed.get(noteId)
      return (elsewhere && (await drive.getFile(elsewhere.id))) || here
    }

    /**
     * Found while sending, and it is this note's own upload: the base is now known. The note goes on as any
     * other, unless something besides the text was changed there: the next pull brings that first.
     */
    async function claim(note: Note, file: DriveFile): Promise<Note | null> {
      const claimed = await confirmEarlier(note, file)
      return !file.trashed && claimed.driveFileId !== null && file.name === claimed.remoteName && locate(file) === (claimed.syncedFolderId ?? null) ? claimed : null
    }

    async function pushUpsert(current: Note, sent: SentSnapshot, folderId: string): Promise<PushOutcome> {
      let note = current
      const nameOver = (existing: string | null) => toFileName({ title: sent.title, remoteName: existing, format: note.format, newFileExtension: note.newFileExtension })
      const mimeType = formatOf(note) === 'markdown' ? MARKDOWN_MIME_TYPE : NOTE_MIME_TYPE
      const upload = { md5: md5(sent.content), title: sent.title, localVersion: sent.localVersion }
      const create = async (reservedId?: string | null) => {
        if (!reservedId && spareIds.length === 0) spareIds.push(...(await drive.generateIds(creations)))
        const id = reservedId ?? spareIds.shift()!
        const name = nameOver(note.remoteName)
        const request = () => drive.createNoteFile(folderId, { id, noteId: note.id, name, mimeType, content: sent.content })
        try {
          return await send(note, { ...upload, name, folderId: sent.folderId }, request, id)
        } catch (error) {
          if (error instanceof DriveApiError && error.status === 400) await store.dropReservation(note.id)
          throw error
        }
      }
      /** Changes the file's parent, with no upload. Nothing to do if it is already there. */
      const moveFrom = (file: DriveFile): NoteFileChanges =>
        locate(file) === sent.folderId || !file.parents?.[0] ? {} : { move: { from: file.parents[0], to: folderId } }
      const update = (file: DriveFile, changes: NoteFileChanges) => {
        const request = () => drive.updateNoteFile(file.id, changes)
        if (changes.content === undefined) return request()
        const place = changes.move ? sent.folderId : (locate(file) ?? null)
        return send(note, { ...upload, name: changes.name ?? file.name, folderId: place }, request)
      }
      const record = (file: DriveFile) => store.recordUploaded(note.id, sent, file, locate(file))
      const recordCreated = async (file: DriveFile) => {
        await store.recordUploaded(note.id, sent, file, locate(file), true)
        if (await isShown(file.id)) await store.fileSeen(note.id)
      }

      if (note.driveFileId === null) {
        // Idempotent create: a previous attempt may have created the file and lost the response.
        const orphan = await findOrphan(note, folderId)
        if (orphan && isOwnUpload(note, orphan)) {
          const claimed = await claim(note, orphan)
          if (!claimed) return 'deferred'
          note = claimed
        } else {
          const { md5Checksum = null } = orphan ?? {}
          const differs = md5Checksum !== upload.md5 && (note.remoteMd5 === null || md5Checksum !== note.remoteMd5)
          // Another device's version of this note, and neither what this one last saw in Drive nor what it has
          // (after the DrivePad folder was lost, for instance): there is no telling which is newer.
          if (orphan && !orphan.trashed && differs) {
            await store.adoptFile(note.id, orphan.id)
            await conflict(note, 'modified', orphan, await drive.downloadContent(orphan.id))
            return 'conflict'
          }
          // Out of the trash, where the text it had may be one that this device never saw.
          if (orphan?.trashed && differs) await store.keepRemoteCopy(note.id, orphan, await drive.downloadContent(orphan.id))
          try {
            const file = orphan
              ? await update(orphan, {
                  name: nameOver(orphan.name),
                  mimeType,
                  content: sent.content,
                  ...(orphan.trashed ? { trashed: false } : {}),
                  ...moveFrom(orphan),
                })
              : null
            if (file && !file.trashed) await record(file)
            // None yet, or Drive did not take it out of the trash.
            else await recordCreated(await create(file ? null : note.reservedDriveId))
          } catch (error) {
            // The file is there after all, only not shown yet. It is looked at before anything is sent.
            if (error instanceof DriveApiError && error.status === 409) return 'blocked'
            throw error
          }
          result.uploaded++
          return 'done'
        }
      }

      const name = nameOver(note.remoteName)
      const remote = await drive.getFile(note.driveFileId!)
      if (!remote && isUnseen(note)) return 'blocked'
      if (remote) note = await seen(note)
      if (!remote || (!remote.trashed && !(await isInside(remote)))) {
        await conflict(note, 'deleted-remotely', null, null)
        return 'conflict'
      }
      if (note.unconfirmed?.length) {
        const confirmed = await confirmEarlier(note, remote)
        if (confirmed !== note) {
          const claimed = await claim(confirmed, remote)
          if (!claimed) return 'deferred'
          note = claimed
        }
      }
      if (remote.trashed) {
        // Only its folder was trashed: the next pull takes the note out of it.
        if (remote.explicitlyTrashed === false) return 'deferred'
        // Trashed by us (deleted, synced, then restored here) and untouched since: bring it back.
        if (remote.version === note.remoteVersion) {
          const file = await update(remote, { trashed: false, name, content: sent.content, ...moveFrom(remote) })
          if (file.trashed) await recordCreated(await create())
          else await record(file)
          result.uploaded++
          return 'done'
        }
        await conflict(note, 'deleted-remotely', remote, null)
        return 'conflict'
      }
      /** Put in the trash by someone between the check above and the write: what was sent went into the trash too. */
      const wasDeletedMeanwhile = async (file: DriveFile) => {
        if (!file.trashed || file.explicitlyTrashed === false) return false
        await conflict(note, 'deleted-remotely', file, null)
        return true
      }
      // Only a move made here changes the file's folder.
      const move = sent.folderId !== (note.syncedFolderId ?? null) ? moveFrom(remote) : {}
      if ((remote.md5Checksum ?? null) !== note.remoteMd5) {
        // Changed in Drive since the base (another device, or our own upload whose response was lost).
        const remoteContent = await drive.downloadContent(remote.id)
        if (remoteContent === sent.content) {
          const changes: NoteFileChanges = { ...(remote.name === name ? {} : { name }), ...move }
          const file = Object.keys(changes).length > 0 ? await drive.updateNoteFile(remote.id, changes) : remote
          if (await wasDeletedMeanwhile(file)) return 'conflict'
          await record(file)
          return 'done'
        }
        const localContentChanged = note.syncedContentHash === null || md5(sent.content) !== note.syncedContentHash
        if (!localContentChanged) return 'deferred' // only the title or folder changed here: the next pull applies the remote text
        await conflict(note, 'modified', remote, remoteContent)
        return 'conflict'
      }

      const changes: NoteFileChanges = { ...move }
      if (upload.md5 !== remote.md5Checksum) {
        changes.content = sent.content
        if (mimeType === MARKDOWN_MIME_TYPE) changes.mimeType = mimeType
      }
      const localRenamed = sent.title !== note.syncedTitle
      // Only a rename made here changes the file's name: an edit never "fixes" the name of an existing document.
      if (name !== remote.name && localRenamed) changes.name = name
      const file = Object.keys(changes).length > 0 ? await update(remote, changes) : remote
      if (await wasDeletedMeanwhile(file)) return 'conflict'
      await record(file)
      if (file !== remote) result.uploaded++
      return 'done'
    }

    async function pushDelete(current: Note, rootId: string): Promise<PushOutcome> {
      let note = current
      let remote: DriveFile | null
      if (note.driveFileId === null) {
        // Never confirmed in Drive, but an interrupted create may have left a file.
        remote = await findOrphan(note, rootId)
        const lastSent = note.unconfirmed?.at(-1)?.at
        if (!remote && lastSent !== undefined && store.now() - lastSent < DOUBT_MS) return 'blocked'
        if (remote) note = await confirmEarlier(note, remote)
      } else {
        remote = await drive.getFile(note.driveFileId)
        if (!remote && isUnseen(note)) return 'blocked'
        if (remote) note = await confirmEarlier(await seen(note), remote)
      }
      if (!remote || remote.trashed || !(await isInside(remote))) {
        await store.recordDeleted(note.id, note.localVersion, remote)
        return 'done'
      }
      const { md5Checksum = null } = remote
      if (md5Checksum !== note.remoteMd5 && (note.remoteMd5 !== null || md5Checksum !== md5(note.content))) {
        if (note.driveFileId === null) await store.adoptFile(note.id, remote.id)
        await conflict(note, 'modified-after-delete', remote, await drive.downloadContent(remote.id))
        return 'conflict'
      }
      const file = await drive.updateNoteFile(remote.id, { trashed: true })
      // Someone changed it between the check and this: their text went into the trash without anyone seeing it here.
      if (file.md5Checksum !== remote.md5Checksum) await store.keepRemoteCopy(note.id, file, await drive.downloadContent(file.id), 'overwritten')
      await store.recordDeleted(note.id, note.localVersion, file)
      if (current.driveFileId !== null) result.deleted++
      return 'done'
    }

    // ---------- Duplicate folders ----------

    /**
     * Brings everything in another DrivePad folder of the account to the one in use, changing only where
     * it is. Nothing is replaced: what both have (the folder came back from the trash after its notes
     * were sent to a new one) stays where it was, as a copy that DrivePad no longer uses.
     */
    async function mergeDuplicate(duplicateId: string, rootId: string) {
      const subfolders = new Map((await drive.listSubfolders()).filter((f) => !f.trashed && isSubfolder(f)).map((f) => [f.id, f]))
      /** A DrivePad folder and every folder in it, parents first: Drive ID → local ID (null = itself). */
      const inside = (topId: string) => {
        const found = new Map<string, string | null>([[topId, null]])
        for (const parentId of found.keys()) {
          for (const f of subfolders.values()) if (f.parents?.includes(parentId)) found.set(f.id, f.appProperties?.[FOLDER_ID_KEY] ?? '')
        }
        return found
      }
      const ours = inside(rootId)
      const extra = inside(duplicateId)
      const destinations = new Map([...ours].map(([driveId, localId]) => [localId, driveId]))

      // A folder goes with everything inside, unless the same one is already there.
      const moved = new Set<string>()
      for (const [driveId, localId] of extra) {
        if (driveId === duplicateId) continue
        const from = subfolders.get(driveId)!.parents![0]
        if (!moved.has(from)) {
          if (destinations.has(localId)) continue
          guard()
          await drive.updateFolder(driveId, { move: { from, to: destinations.get(extra.get(from)!)! } })
          destinations.set(localId, driveId)
        }
        moved.add(driveId)
      }

      const noteIdOf = (file: DriveFile) => file.appProperties![NOTE_ID_KEY]
      const here = new Set((await drive.listFolderFiles([...ours.keys(), ...moved])).filter(isNoteFile).map(noteIdOf))
      for (const file of await drive.listFolderFiles([...extra.keys()].filter((id) => !moved.has(id)))) {
        const from = file.parents?.[0] ?? ''
        if (file.trashed || !isNoteFile(file) || here.has(noteIdOf(file)) || !extra.has(from)) continue
        guard()
        await drive.moveFile(file.id, from, destinations.get(extra.get(from)!)!)
        here.add(noteIdOf(file))
      }

      await mergeAssets(duplicateId, rootId)

      const left = (await drive.listChildren(duplicateId)).filter((f) => !isReleased(f))
      if (left.length === 0) await drive.releaseFolder(duplicateId)
      // With two folders in use, devices would go on changing different copies of the same note.
      else if (left.every((f) => isSubfolder(f) || (isNoteFile(f) && here.has(noteIdOf(f))))) await drive.retireAppFolder(duplicateId)
    }

    /** The folder of images goes as it is; if there is one already, its files go there. Files with the same name or image live side by side. */
    async function mergeAssets(duplicateId: string, rootId: string) {
      const extra = (await drive.listChildren(duplicateId)).filter(isAssetsFolder)
      if (extra.length === 0) return
      let target = (await drive.listChildren(rootId)).find(isAssetsFolder)
      for (const folder of extra) {
        guard()
        if (!target) {
          target = await drive.updateFolder(folder.id, { move: { from: duplicateId, to: rootId } })
          continue
        }
        for (const file of await drive.listChildren(folder.id)) {
          guard()
          await drive.moveFile(file.id, folder.id, target.id)
        }
        if ((await drive.listChildren(folder.id)).length === 0) await drive.releaseFolder(folder.id)
      }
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
