import { takenNames } from '@/features/notes/displayName'
import type { FileAccess, FileSource } from '@/services/files/fileAccess'
import type { notesRepository } from '@/services/storage/notesRepository'
import type { LocalFileLink, Note } from '@/types/note'
import { md5 } from '@/utils/md5'
import { freeFileTitle, MAX_TEXT_FILE_BYTES, noteNameFor, readText, type UnreadableReason } from './textFiles'

/**
 * The one way files of this device become notes, wherever they come from (the system's "Open with", the menu's
 * "Abrir arquivo…"). A file opens as a note of this device only: it goes to Drive only if the user links that note
 * to an account, as any local note. Opening a file again opens the same note, never a second one.
 */

type Notes = Pick<typeof notesRepository, 'listActive' | 'activeTitles' | 'create' | 'updateContent' | 'setLocalFile'>

/** The handles files were given with in this page, by note (`sessionHandles`). */
export interface GivenHandles {
  of(noteId: string): FileSystemFileHandle | undefined
  remember(noteId: string, handle: FileSystemFileHandle): void
  forget(noteId: string): void
}

interface Deps {
  notes: Notes
  access: Pick<FileAccess, 'sameEntry'>
  handles?: GivenHandles
}

/**
 * - `created`: a new note. `apartFrom`: a note of a file with the same name, kept as it was, that could not be told
 *   to be of this very file.
 * - `reopened`: the note it was opened in before, as it is.
 * - `updated`: that note, with what the file has now (it had nothing new of its own).
 * - `diverged`: the file and its note both changed since: the file opens in a new note, and `previousNoteId`
 *   keeps its own text (no longer tied to the file).
 */
export type OpenedFile =
  | { name: string; noteId: string; how: 'created'; apartFrom?: string }
  | { name: string; noteId: string; how: 'reopened' | 'updated' }
  | { name: string; noteId: string; how: 'diverged'; previousNoteId: string }
export interface RefusedFile {
  name: string
  reason: UnreadableReason
}

export interface OpenFilesResult {
  opened: OpenedFile[]
  refused: RefusedFile[]
}

const linkTo = (source: FileSource & { file: File }, text: string): LocalFileLink => ({
  name: source.file.name,
  size: source.file.size,
  lastModified: source.file.lastModified,
  hash: md5(text),
})

/**
 * The note this file was opened in before, among the notes of a file with the same name (a name alone never tells):
 * - `proven`: the browser says it is the very same file (handles given in this page). Only then may the note take
 *   what the file has now.
 * - `likely`: no handle to ask, or the browser cannot answer; the only note whose file had this size, date and text
 *   when DrivePad last read or wrote it. Its text is never replaced: the file has nothing it lacks.
 * Anything else (changed since, two that fit, none) is not known to be the same file: it opens in a new note.
 */
async function noteOf(source: FileSource & { file: File }, link: LocalFileLink, notes: Note[], deps: Deps) {
  const { file, handle } = source
  const named = notes.filter((note) => note.localFile?.name === file.name)
  const others = new Set<string>()
  if (handle) {
    for (const note of named) {
      const given = deps.handles?.of(note.id)
      if (!given) continue
      try {
        if (await deps.access.sameEntry(handle, given)) return { note, proven: true, unsure: [] }
        others.add(note.id)
      } catch {
        // The browser cannot tell: as without handles.
      }
    }
  }
  // Those the browser did not say are other files.
  const unsure = named.filter(({ id }) => !others.has(id))
  const fit = unsure.filter(({ localFile: kept }) => kept!.size === link.size && kept!.lastModified === link.lastModified && kept!.hash === link.hash)
  return { note: fit.length === 1 ? fit[0] : undefined, proven: false, unsure }
}

export async function openTextFiles(sources: readonly FileSource[], deps: Deps): Promise<OpenFilesResult> {
  const { notes } = deps
  const result: OpenFilesResult = { opened: [], refused: [] }
  const opened = (entry: OpenedFile, source: FileSource) => {
    result.opened.push(entry)
    // Writing back only into the file this note was just read from.
    if (source.handle) deps.handles?.remember(entry.noteId, source.handle)
    else deps.handles?.forget(entry.noteId)
  }
  // One after the other: the same file twice in one go opens one note.
  for (const source of sources) {
    const { file } = source
    if (!file) {
      result.refused.push({ name: source.name, reason: 'unreadable' })
      continue
    }
    if (file.size > MAX_TEXT_FILE_BYTES) {
      result.refused.push({ name: source.name, reason: 'too-large' })
      continue
    }
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await file.arrayBuffer())
    } catch {
      result.refused.push({ name: source.name, reason: 'unreadable' })
      continue
    }
    const read = readText(bytes)
    if (!read.ok) {
      result.refused.push({ name: source.name, reason: read.reason })
      continue
    }
    const readable = { ...source, file }
    const link = linkTo(readable, read.text)
    const known = await noteOf(readable, link, await notes.listActive(), deps)
    const existing = known.note
    if (existing?.localFile) {
      if (existing.localFile.hash === link.hash) {
        await notes.setLocalFile(existing.id, link)
        opened({ name: source.name, noteId: existing.id, how: 'reopened' }, source)
        continue
      }
      // Changed outside DrivePad (only a proven file gets here). Only a note with nothing of its own since takes the
      // new text.
      if (known.proven && md5(existing.content) === existing.localFile.hash) {
        await notes.updateContent(existing.id, read.text)
        await notes.setLocalFile(existing.id, link)
        opened({ name: source.name, noteId: existing.id, how: 'updated' }, source)
        continue
      }
      await notes.setLocalFile(existing.id, null)
      deps.handles?.forget(existing.id)
      const note = await create(readable, read.text, link, notes)
      opened({ name: source.name, noteId: note.id, how: 'diverged', previousNoteId: existing.id }, source)
      continue
    }
    const note = await create(readable, read.text, link, notes)
    const apartFrom = known.unsure[0]?.id
    opened({ name: source.name, noteId: note.id, how: 'created', ...(apartFrom ? { apartFrom } : {}) }, source)
  }
  return result
}

async function create(source: FileSource & { file: File }, text: string, link: LocalFileLink, notes: Notes) {
  const name = noteNameFor(source.file.name)
  return notes.create({
    title: freeFileTitle(name, takenNames(await notes.activeTitles())),
    format: name.format,
    newFileExtension: name.newFileExtension,
    content: text,
    // Of this device only, whatever account is connected: sending it to Drive is the user's choice.
    accountId: null,
    localFile: link,
  })
}
