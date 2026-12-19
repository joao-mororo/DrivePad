import { FOLDER_ID_KEY, FOLDER_MIME_TYPE, isReleased, isSubfolder, NOTE_ID_KEY, SUBFOLDER_MARKER, UNSEEN_MS, type DriveApi } from '@/services/google/driveClient'
import type { DriveFile } from '@/types/google'
import type { Folder } from '@/types/folder'
import type { RemoteFolder } from './folderStore'

const parentOf = (file: DriveFile) => file.parents?.[0] ?? ''
const localIdOf = (file: DriveFile) => file.appProperties?.[FOLDER_ID_KEY] ?? ''

/** Drive's `version` only grows: a smaller one is an outdated answer from a listing. */
export function isOutdated(file: DriveFile, knownVersion: string | null): boolean {
  return file.version !== undefined && knownVersion !== null && BigInt(file.version) < BigInt(knownVersion)
}

/** A folder that Drive created and does not show yet, as it was confirmed. */
const asConfirmed = (folder: Folder, parentDriveId: string): DriveFile => ({
  id: folder.driveFolderId!,
  name: folder.remoteName ?? folder.name,
  mimeType: FOLDER_MIME_TYPE,
  createdTime: new Date(folder.createdAt).toISOString(),
  trashed: false,
  parents: [parentDriveId],
  ...(folder.remoteVersion !== null ? { version: folder.remoteVersion } : {}),
  appProperties: { [SUBFOLDER_MARKER.key]: SUBFOLDER_MARKER.value, [FOLDER_ID_KEY]: folder.id },
})

/** DrivePad's folders as they are in Drive now. */
export interface RemoteTree {
  live: RemoteFolder[]
  /** Local IDs of known folders that are no longer in DrivePad. */
  gone: Set<string>
  /** Local IDs of folders just created that Drive has now shown. */
  seen: Set<string>
  /** Folders in the trash, inside DrivePad, parents before children. Released ones (see `released`) have an empty `id`. */
  trashed: RemoteFolder[]
  /**
   * Drive IDs of the folders that DrivePad let go of (deleted in the app), live
   * ones only. What another device put there at that very moment counts as being
   * in the root.
   */
  released: Set<string>
  /** Drive folder ID → local folder ID (null = root), live folders only. */
  places: Map<string, string | null>
}

/**
 * Reads the whole hierarchy with one search. Searches may lag behind recent
 * changes, so nothing is taken as deleted, and no outdated answer is used,
 * without reading that folder by ID first.
 */
export async function readRemoteTree(drive: DriveApi, rootId: string, known: readonly Folder[], now: number): Promise<RemoteTree> {
  const files = new Map((await drive.listSubfolders()).map((f) => [f.id, f]))
  const driveIds = new Map(known.map((f) => [f.id, f.driveFolderId]))
  const unseen = new Set<string>()
  for (const folder of known) {
    if (folder.driveFolderId === null) continue
    const listed = files.get(folder.driveFolderId)
    if (listed ? !isOutdated(listed, folder.remoteVersion) : folder.deletedAt !== null && folder.syncStatus === 'synced') continue
    const file = await drive.getFile(folder.driveFolderId)
    if (file && (isSubfolder(file) || isReleased(file))) files.set(file.id, file)
    else if (!file && folder.unseenSince !== undefined && now - folder.unseenSince < UNSEEN_MS) {
      unseen.add(folder.id)
      const parentId = folder.syncedParentId === null ? rootId : driveIds.get(folder.syncedParentId)
      if (parentId) files.set(folder.driveFolderId, asConfirmed(folder, parentId))
    } else files.delete(folder.driveFolderId)
  }
  const checked = new Set([rootId])
  // Parents that the search does not show yet (what is added here is visited too).
  for (const file of files.values()) {
    const parentId = parentOf(file)
    if (file.trashed || !parentId || files.has(parentId) || checked.has(parentId)) continue
    checked.add(parentId)
    const parent = await drive.getFile(parentId)
    if (parent && (isSubfolder(parent) || isReleased(parent))) files.set(parent.id, parent)
  }

  const released = [...files.values()].filter(isReleased)
  for (const file of released) files.delete(file.id)

  const children = new Map<string, DriveFile[]>()
  for (const file of files.values()) children.set(parentOf(file), [...(children.get(parentOf(file)) ?? []), file])
  const places = new Map<string, string | null>([[rootId, null]])
  const live = new Map<string, RemoteFolder[]>()
  const trashed: RemoteFolder[] = []
  for (const file of released) {
    if (file.trashed) trashed.push({ id: '', file, parentId: null })
    else places.set(file.id, null)
  }
  // Only what can be reached from the root: a folder moved out of DrivePad is no longer ours.
  const reached: { driveId: string; id: string | null }[] = [{ driveId: rootId, id: null }, ...released.map((f) => ({ driveId: f.id, id: null }))]
  for (const parent of reached) {
    for (const file of children.get(parent.driveId) ?? []) {
      const id = localIdOf(file)
      if (!id) continue
      reached.push({ driveId: file.id, id })
      const remote = { id, file, parentId: parent.id }
      if (file.trashed) trashed.push(remote)
      else {
        places.set(file.id, id)
        live.set(id, [...(live.get(id) ?? []), remote])
      }
    }
  }

  return {
    // Two Drive folders of the same local one (a lost response): both are it, and one represents it.
    live: [...live].map(([id, twins]) => {
      const oldestFirst = twins.sort((a, b) => Date.parse(a.file.createdTime) - Date.parse(b.file.createdTime) || (a.file.id < b.file.id ? -1 : 1))
      return oldestFirst.find((t) => t.file.id === driveIds.get(id)) ?? oldestFirst[0]
    }),
    gone: new Set(known.filter((f) => f.driveFolderId !== null && !live.has(f.id)).map((f) => f.id)),
    seen: new Set(known.filter((f) => f.unseenSince !== undefined && !unseen.has(f.id)).map((f) => f.id)),
    trashed,
    released: new Set(released.filter((f) => !f.trashed).map((f) => f.id)),
    places,
  }
}

/**
 * Whether a folder is inside DrivePad, reading each parent by ID: for places
 * that `readRemoteTree` did not see (created or moved a moment ago).
 */
export async function isInsideTree(drive: DriveApi, tree: RemoteTree, folderId: string | undefined): Promise<boolean> {
  const seen = new Set<string>()
  for (let at = folderId; at && !seen.has(at); ) {
    if (tree.places.has(at)) return true
    seen.add(at)
    const folder = await drive.getFile(at)
    if (!folder || folder.trashed) return false
    if (isReleased(folder)) return true // let go of by another device a moment ago: the next pull takes the item to the root
    if (!isSubfolder(folder)) return false
    at = folder.parents?.[0]
  }
  return false
}

/**
 * Trashed folders holding notes that nobody trashed: the folder was removed in
 * Drive with the notes inside, or another device moved a note into it at the
 * moment it was being removed. Returns those folders with the ones above and
 * below them, parents first.
 */
export function foldersWithNotesToRescue(tree: RemoteTree, files: readonly DriveFile[], isWanted: (noteId: string) => boolean): RemoteFolder[] {
  const trashed = new Map(tree.trashed.map((f) => [f.file.id, f]))
  const affected = new Set<string>()
  for (const file of files) {
    const noteId = file.appProperties?.[NOTE_ID_KEY]
    if (!noteId || !file.trashed || file.explicitlyTrashed !== false || !isWanted(noteId)) continue
    for (let at = trashed.get(parentOf(file)); at; at = trashed.get(parentOf(at.file))) affected.add(at.file.id)
  }
  for (const folder of tree.trashed) if (affected.has(parentOf(folder.file))) affected.add(folder.file.id)
  return tree.trashed.filter((f) => affected.has(f.file.id))
}
