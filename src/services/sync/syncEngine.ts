import { folderIdOf, withDepth } from '@/features/folders/folderRules'
import { formatOf, identifyFile, MARKDOWN_MIME_TYPE, toFileName } from '@/features/notes/noteRules'
import { AppFolderError, createAppFolderService } from '@/services/google/appFolder'
import { FOLDER_ID_KEY, isReleased, isSubfolder, NOTE_ID_KEY, NOTE_MIME_TYPE, type DriveApi, type DriveMove, type FolderChanges, type NoteFileChanges } from '@/services/google/driveClient'
import { authLossOf, DriveApiError, type AuthLossReason } from '@/services/google/driveErrors'
import type { AccountsRepository } from '@/services/storage/accountsRepository'
import type { DriveFile } from '@/types/google'
import type { Note, SyncQueueItem } from '@/types/note'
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

    // ---------- Pull ----------

    /** Where things are in Drive; kept up to date as folders are created. */
    let tree: RemoteTree = { live: [], gone: new Set(), trashed: [], released: new Set(), places: new Map() }
    /** Drive files of notes with no file recorded here (an upload whose response was lost). */
    const unclaimed = new Map<string, DriveFile>()

    /** Local folder the file is in (null = root), or undefined if that place is not known. */
    const locate = (file: DriveFile) => tree.places.get(file.parents?.[0] ?? '')
    const isInside = (file: DriveFile) => isInsideTree(drive, tree, file.parents?.[0])

    /** Brings the hierarchy on this side up to date and returns every note file in it. */
    async function pullFolders(rootId: string): Promise<DriveFile[]> {
      for (let attempt = 0; ; attempt++) {
        tree = await readRemoteTree(drive, rootId, await store.folders.forAccount(accountId))
        guard()
        const places = [...tree.places.keys(), ...tree.trashed.map((f) => f.file.id)]
        const files = (await drive.listFolderFiles(places)).filter(isNoteFile)
        guard()
        const deletedHere = new Set((await store.notesForAccount(accountId)).filter((n) => n.deletedAt !== null).map((n) => n.id))
        const rescue = attempt === 0 ? foldersWithNotesToRescue(tree, files, (noteId) => !deletedHere.has(noteId)) : []
        if (rescue.length === 0) {
          await leaveReleased(files, rootId)
          await store.folders.applyRemote(accountId, tree.live, tree.gone)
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
          candidates.find((f) => f.id === note?.driveFileId) ?? candidates.find((f) => !f.trashed) ?? candidates[0]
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
        // Never uploaded yet: push adopts the file (idempotent create).
        if (note.driveFileId === null) {
          unclaimed.set(noteId, remote)
          continue
        }
        await reconcile(note, remote)
      }

      // Files we know that were not listed: deleted forever, moved out, or access lost.
      for (const note of await store.notesForAccount(accountId)) {
        guard()
        const settledTombstone = note.deletedAt !== null && note.localVersion <= note.syncedVersion
        if (note.driveFileId && !listedIds.has(note.driveFileId) && note.syncStatus !== 'conflict' && !settledTombstone) {
          await reconcileUnlisted(note)
        }
      }
      await store.folders.settleNotes(accountId)
    }

    /** Not seeing a file in the listing does not prove that it is gone: it is asked for by ID. */
    async function reconcileUnlisted(note: Note) {
      const file = await drive.getFile(note.driveFileId!)
      if (!file) return reconcileMissing(note)
      // In the trash only because of its folder: the next run sees both.
      if (file.trashed) return file.explicitlyTrashed === false ? undefined : reconcile(note, file)
      if (locate(file) !== undefined) return reconcile(note, file)
      // In a folder created a moment ago, perhaps: then the next run finds it.
      if (!(await isInside(file))) return reconcileMissing(note)
    }

    async function reconcile(note: Note, remote: DriveFile) {
      if (note.syncStatus === 'conflict') return // waiting for the user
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
        const retryAt = await store.failItem(item.id!, message)
        result.retryAt = result.retryAt === null ? retryAt : Math.min(result.retryAt, retryAt)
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

      let file: DriveFile | null = null
      if (folder.driveFolderId !== null) file = await drive.getFile(folder.driveFolderId)
      else {
        // Idempotent create: a previous attempt may have created it and lost the response.
        for (const found of await drive.findSubfolders(id)) if (!file && !found.trashed && (await isInside(found))) file = found
        file ??= await drive.createSubfolder(parent, { folderId: id, name: sent.name })
      }
      if (!file || file.trashed || !(await isInside(file))) return 'deferred' // removed in Drive: the next pull decides

      // Only what was changed here is sent.
      const changes: FolderChanges = {}
      if ((isNew || sent.name !== folder.syncedName) && file.name !== sent.name) changes.name = sent.name
      if ((isNew || sent.parentId !== folder.syncedParentId) && locate(file) !== sent.parentId) {
        changes.move = { from: file.parents![0], to: parent }
      }
      if (Object.keys(changes).length > 0) file = await drive.updateFolder(file.id, changes)
      tree.places.set(file.id, id)
      await store.folders.recordPushed(id, sent, file, locate(file) === sent.parentId)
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

    async function pushNotes(rootId: string) {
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
    async function findOrphan(noteId: string, folderId: string): Promise<DriveFile | null> {
      const here = await drive.findNoteFile(folderId, noteId)
      if (here && !here.trashed) return here
      const elsewhere = unclaimed.get(noteId)
      return (elsewhere && (await drive.getFile(elsewhere.id))) || here
    }

    async function pushUpsert(note: Note, sent: SentSnapshot, folderId: string): Promise<PushOutcome> {
      const nameOver = (existing: string | null) => toFileName({ title: sent.title, remoteName: existing, format: note.format, newFileExtension: note.newFileExtension })
      const name = nameOver(note.remoteName)
      const mimeType = formatOf(note) === 'markdown' ? MARKDOWN_MIME_TYPE : NOTE_MIME_TYPE
      const create = () => drive.createNoteFile(folderId, { noteId: note.id, name, mimeType, content: sent.content })
      /** Changes the file's parent, with no upload. Nothing to do if it is already there. */
      const moveFrom = (file: DriveFile): NoteFileChanges =>
        locate(file) === sent.folderId || !file.parents?.[0] ? {} : { move: { from: file.parents[0], to: folderId } }
      const record = (file: DriveFile) => store.recordUploaded(note.id, sent, file, locate(file))

      if (note.driveFileId === null) {
        // Idempotent create: a previous attempt may have created the file and lost the response.
        const orphan = await findOrphan(note.id, folderId)
        let file = orphan
          ? await drive.updateNoteFile(orphan.id, {
              name: nameOver(orphan.name),
              mimeType,
              content: sent.content,
              ...(orphan.trashed ? { trashed: false } : {}),
              ...moveFrom(orphan),
            })
          : await create()
        if (file.trashed) file = await create() // Drive did not take it out of the trash
        await record(file)
        result.uploaded++
        return 'done'
      }

      const remote = await drive.getFile(note.driveFileId)
      if (!remote || (!remote.trashed && !(await isInside(remote)))) {
        await conflict(note, 'deleted-remotely', null, null)
        return 'conflict'
      }
      if (remote.trashed) {
        // Only its folder was trashed: the next pull takes the note out of it.
        if (remote.explicitlyTrashed === false) return 'deferred'
        // Trashed by us (deleted, synced, then restored here) and untouched since: bring it back.
        if (remote.version === note.remoteVersion) {
          const file = await drive.updateNoteFile(remote.id, { trashed: false, name, content: sent.content, ...moveFrom(remote) })
          await record(file.trashed ? await create() : file)
          result.uploaded++
          return 'done'
        }
        await conflict(note, 'deleted-remotely', remote, null)
        return 'conflict'
      }
      // Only a move made here changes the file's folder.
      const move = sent.folderId !== (note.syncedFolderId ?? null) ? moveFrom(remote) : {}
      if ((remote.md5Checksum ?? null) !== note.remoteMd5) {
        // Changed in Drive since the base (another device, or our own upload whose response was lost).
        const remoteContent = await drive.downloadContent(remote.id)
        if (remoteContent === sent.content) {
          const changes: NoteFileChanges = { ...(remote.name === name ? {} : { name }), ...move }
          await record(Object.keys(changes).length > 0 ? await drive.updateNoteFile(remote.id, changes) : remote)
          return 'done'
        }
        const localContentChanged = note.syncedContentHash === null || md5(sent.content) !== note.syncedContentHash
        if (!localContentChanged) return 'deferred' // only the title or folder changed here: the next pull applies the remote text
        await conflict(note, 'modified', remote, remoteContent)
        return 'conflict'
      }

      const changes: NoteFileChanges = { ...move }
      if (md5(sent.content) !== remote.md5Checksum) {
        changes.content = sent.content
        if (mimeType === MARKDOWN_MIME_TYPE) changes.mimeType = mimeType
      }
      const localRenamed = sent.title !== note.syncedTitle
      // Only a rename made here changes the file's name: an edit never "fixes" the name of an existing document.
      if (name !== remote.name && localRenamed) changes.name = name
      const file = Object.keys(changes).length > 0 ? await drive.updateNoteFile(remote.id, changes) : remote
      await record(file)
      if (file !== remote) result.uploaded++
      return 'done'
    }

    async function pushDelete(note: Note, rootId: string): Promise<PushOutcome> {
      if (note.driveFileId === null) {
        // Never confirmed in Drive, but an interrupted create may have left a file.
        const orphan = await findOrphan(note.id, rootId)
        const file = orphan && !orphan.trashed ? await drive.updateNoteFile(orphan.id, { trashed: true }) : null
        await store.recordDeleted(note.id, note.localVersion, file)
        return 'done'
      }
      const remote = await drive.getFile(note.driveFileId)
      if (!remote || remote.trashed || !(await isInside(remote))) {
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

    async function mergeDuplicate(duplicateId: string, rootId: string) {
      for (const folder of await drive.listSubfolders()) {
        if (folder.trashed || isReleased(folder) || !folder.parents?.includes(duplicateId)) continue
        guard()
        // It goes with everything inside, unless the canonical folder already has the same one.
        const twins = await drive.findSubfolders(folder.appProperties![FOLDER_ID_KEY])
        if (twins.every((t) => t.id === folder.id || t.trashed)) await drive.updateFolder(folder.id, { move: { from: duplicateId, to: rootId } })
      }
      for (const file of await drive.listFolderFiles([duplicateId])) {
        guard()
        if (file.trashed || !isNoteFile(file)) continue
        const existing = await drive.findNoteFile(rootId, file.appProperties![NOTE_ID_KEY])
        if (!existing) await drive.moveFile(file.id, duplicateId, rootId)
      }
      if ((await drive.listChildren(duplicateId)).every(isReleased)) await drive.releaseFolder(duplicateId)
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
