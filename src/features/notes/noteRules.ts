import type { Note, NoteFormat } from '@/types/note'

/**
 * Pure business rules for notes. No I/O here: easy to test and reuse
 * from both the UI and the sync engine.
 */

export const DEFAULT_TITLE = 'Sem título'
export const TITLE_MAX_LENGTH = 120

/** Extension given to a new file of each format. Notes without a stored format predate Markdown: plain text. */
export const FORMAT_EXTENSION: Record<NoteFormat, string> = { text: '.txt', markdown: '.md' }
/** Format of every note created from now on. */
export const DEFAULT_FORMAT: NoteFormat = 'markdown'
export const MARKDOWN_MIME_TYPE = 'text/markdown'

const OWN_EXTENSION: Record<NoteFormat, RegExp> = { text: /\.txt$/i, markdown: /\.(md|markdown)$/i }

// Characters that are invalid in file names on Windows (and awkward elsewhere).
// eslint-disable-next-line no-control-regex
const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/i

export type TitleValidation =
  | { ok: true; title: string }
  | { ok: false; error: string }

/** Normalizes user input into a title that is safe to use as a file name, without the format's own extension. */
export function sanitizeTitle(raw: string, format: NoteFormat = 'text'): string {
  let title = raw.replace(INVALID_FILENAME_CHARS, ' ').replace(/\s+/g, ' ').trim()
  title = title.replace(OWN_EXTENSION[format], '').trim()
  // Trailing dots are stripped by Windows when saving files.
  title = title.replace(/\.+$/, '').trim()
  return title.slice(0, TITLE_MAX_LENGTH).trim()
}

export function validateTitle(
  raw: string,
  existingTitles: readonly string[],
  currentTitle?: string,
  format: NoteFormat = 'text',
): TitleValidation {
  const title = sanitizeTitle(raw, format)
  if (!title) return { ok: false, error: 'O nome não pode ficar vazio.' }
  if (RESERVED_WINDOWS_NAMES.test(title)) {
    return { ok: false, error: 'Esse nome é reservado pelo sistema. Escolha outro.' }
  }
  const key = title.toLocaleLowerCase()
  const clash = existingTitles.some(
    (t) => t.toLocaleLowerCase() === key && t !== currentTitle,
  )
  if (clash) return { ok: false, error: 'Já existe uma anotação com esse nome.' }
  return { ok: true, title }
}

/** Returns `base`, or `base 2`, `base 3`… so that it does not clash with existing titles. */
export function uniqueTitle(base: string, existingTitles: readonly string[], format: NoteFormat = 'text'): string {
  const taken = new Set(existingTitles.map((t) => t.toLocaleLowerCase()))
  const clean = sanitizeTitle(base, format) || DEFAULT_TITLE
  if (!taken.has(clean.toLocaleLowerCase())) return clean
  for (let n = 2; ; n++) {
    const candidate = `${clean} ${n}`
    if (!taken.has(candidate.toLocaleLowerCase())) return candidate
  }
}

type NamedNote = Pick<Note, 'title' | 'remoteName' | 'format' | 'newFileExtension'>

export function formatOf(note: Pick<Note, 'format'> | null | undefined): NoteFormat {
  return note?.format ?? 'text'
}

/**
 * Extension of a note's file. A file that already exists in Drive keeps
 * exactly what it has (`.MD`, `.markdown`, or no extension at all): DrivePad
 * never adds or changes the extension of an existing document.
 */
export function extensionOf(note: Pick<Note, 'remoteName' | 'format' | 'newFileExtension'>): string {
  const format = formatOf(note)
  if (note.remoteName === null) {
    const chosen = note.newFileExtension
    return chosen !== undefined && (chosen === '' || OWN_EXTENSION[format].test(chosen)) ? chosen : FORMAT_EXTENSION[format]
  }
  const own = OWN_EXTENSION[format].exec(note.remoteName)?.[0]
  if (own) return own
  // A Markdown note whose file says otherwise was renamed by an app version that only knew .txt.
  return format === 'markdown' && OWN_EXTENSION.text.test(note.remoteName) ? FORMAT_EXTENSION.markdown : ''
}

export function toFileName(note: NamedNote): string {
  return `${note.title}${extensionOf(note)}`
}

/**
 * Local metadata to correct in a note whose file in Drive is `.md` but that is
 * still recorded as plain text: it was downloaded by a version that only knew
 * .txt, which also took the extension for part of the title. Null when there is
 * nothing to correct. A title changed here and not sent yet is kept.
 */
export function recognizeMarkdown(
  note: Pick<Note, 'format' | 'title' | 'syncedTitle' | 'remoteName' | 'conflict'>,
): Pick<Note, 'format' | 'title' | 'syncedTitle' | 'conflict'> | null {
  if (note.format === 'markdown' || note.remoteName === null || !OWN_EXTENSION.markdown.test(note.remoteName)) return null
  const known = { format: 'markdown' } as const
  const { title: remoteTitle } = identifyFile({ name: note.remoteName }, known)
  const { conflict } = note
  return {
    format: 'markdown',
    title: note.title === note.syncedTitle ? remoteTitle : sanitizeTitle(note.title, 'markdown') || remoteTitle,
    syncedTitle: remoteTitle,
    conflict: conflict?.remoteName ? { ...conflict, remoteTitle: identifyFile({ name: conflict.remoteName }, known).title } : conflict,
  }
}

/**
 * Title and format of a file in Drive. The extension decides; without a known
 * one, the MIME type (set by DrivePad on creation) and then what we already
 * knew about the note.
 */
export function identifyFile(
  file: { name: string; mimeType?: string },
  known?: Pick<Note, 'format'>,
): { title: string; format: NoteFormat } {
  let name = file.name
  let format: NoteFormat
  const markdownBefore = known ? known.format === 'markdown' : file.mimeType === MARKDOWN_MIME_TYPE
  if (markdownBefore && /\.(md|markdown)\.txt$/i.test(name)) {
    // `x.md` renamed to `x.md.txt` by an app version that only knew .txt (and never wrote the Markdown type,
    // so an old note that really is called `x.md` stays plain text).
    name = name.replace(OWN_EXTENSION.text, '')
    format = 'markdown'
  } else if (OWN_EXTENSION.markdown.test(name)) format = 'markdown'
  else if (OWN_EXTENSION.text.test(name)) format = 'text'
  else format = known ? formatOf(known) : file.mimeType === MARKDOWN_MIME_TYPE ? 'markdown' : 'text'
  return { title: sanitizeTitle(name, format) || DEFAULT_TITLE, format }
}
