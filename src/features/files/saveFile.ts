import type { FileAccess } from '@/services/files/fileAccess'
import type { notesRepository } from '@/services/storage/notesRepository'
import type { Note } from '@/types/note'
import { md5 } from '@/utils/md5'
import { readText } from './textFiles'

/**
 * Saving a note back into the file of this device it was opened from. Only with the handle the file was given with in
 * this page (Chromium: `sessionHandles`), and only over
 * what DrivePad last read or wrote there: a file changed by another program meanwhile is not replaced unless the
 * user says so. Drive has nothing to do with it (that is the note's own sync, if it has an account).
 *
 * - `unchanged`: the file already has this text (nothing written).
 * - `no-file`: the note has no file it can write into in this page (no handle: a browser without them, or a file not
 *   opened again since the app was opened).
 * - `denied`: the browser did not allow writing.
 * - `missing`: the file is no longer there (moved, deleted, its drive gone).
 * - `changed`: another program changed the file since; `force` replaces it anyway.
 * - `failed`: writing did not work (locked, read-only, full disk); the file may be as it was.
 */
export type SaveToFileResult = 'saved' | 'unchanged' | 'no-file' | 'denied' | 'missing' | 'changed' | 'failed'

type Notes = Pick<typeof notesRepository, 'setLocalFile'>

/** Whether the note has text its file does not. */
export const hasUnsavedFileChanges = (note: Pick<Note, 'content' | 'localFile'>): boolean => !!note.localFile && md5(note.content) !== note.localFile.hash

export async function saveToFile(
  note: Pick<Note, 'id' | 'content' | 'localFile'>,
  deps: { notes: Notes; access: FileAccess; handle: FileSystemFileHandle | undefined; permission: Promise<boolean>; force?: boolean },
): Promise<SaveToFileResult> {
  const link = note.localFile
  const { handle } = deps
  if (!link || !handle) return 'no-file'
  const hash = md5(note.content)
  if (!(await deps.permission.catch(() => false))) return 'denied'
  let current: File
  try {
    current = await deps.access.read(handle)
  } catch (error) {
    const name = error instanceof DOMException ? error.name : ''
    return name === 'NotAllowedError' ? 'denied' : name === 'NotFoundError' ? 'missing' : 'failed'
  }
  const onDisk = readText(new Uint8Array(await current.arrayBuffer()))
  const diskHash = onDisk.ok ? md5(onDisk.text) : null
  if (diskHash === hash) {
    if (link.hash !== hash) await deps.notes.setLocalFile(note.id, { ...link, hash, size: current.size, lastModified: current.lastModified })
    return 'unchanged'
  }
  if (diskHash !== link.hash && !deps.force) return 'changed'
  try {
    await deps.access.write(handle, note.content)
  } catch (error) {
    return error instanceof DOMException && error.name === 'NotAllowedError' ? 'denied' : error instanceof DOMException && error.name === 'NotFoundError' ? 'missing' : 'failed'
  }
  const written = await deps.access.read(handle).catch(() => null)
  await deps.notes.setLocalFile(note.id, { ...link, hash, size: written?.size ?? new Blob([note.content]).size, lastModified: written?.lastModified ?? Date.now() })
  return 'saved'
}
