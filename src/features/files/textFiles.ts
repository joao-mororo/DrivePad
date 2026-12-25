import { DEFAULT_TITLE, sanitizeTitle, TITLE_MAX_LENGTH } from '@/features/notes/noteRules'
import type { NoteFormat } from '@/types/note'
import { TEXT_FILE_TYPES } from './textFileTypes'

export { TEXT_FILE_TYPES }

/**
 * Text files DrivePad opens, as text: no format gets an editor of its own. Pure rules: nothing here touches the
 * browser.
 */

/** For `<input accept>`: the extensions, and any text type the system knows by its MIME type. */
export const TEXT_FILE_ACCEPT = ['text/*', ...Object.values(TEXT_FILE_TYPES).flat()].join(',')

/** Larger files are refused before being read: the whole text lives in the note, the editor and Drive. */
export const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024

export type UnreadableReason = 'too-large' | 'binary' | 'encoding' | 'unreadable'

export type ReadTextResult = { ok: true; text: string } | { ok: false; reason: UnreadableReason }

/**
 * The text of a file, exactly as it is: line breaks, a leading BOM (kept as U+FEFF, so saving writes it back) and
 * every character. Only UTF-8 (ASCII included) is read: anything else could not be saved back unchanged.
 */
export function readText(bytes: Uint8Array): ReadTextResult {
  if (bytes.length > MAX_TEXT_FILE_BYTES) return { ok: false, reason: 'too-large' }
  // UTF-16 marks: text, but not in an encoding this app writes.
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return { ok: false, reason: 'encoding' }
  // Text never has NUL; images, PDFs, archives and executables do (whatever their extension says).
  if (bytes.includes(0)) return { ok: false, reason: 'binary' }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  } catch {
    return { ok: false, reason: 'encoding' }
  }
}

export const UNREADABLE_MESSAGE: Record<UnreadableReason, string> = {
  'too-large': `maior que ${MAX_TEXT_FILE_BYTES / 1024 / 1024} MB`,
  binary: 'não é um arquivo de texto',
  encoding: 'não está em UTF-8',
  unreadable: 'não pôde ser lido',
}

const MARKDOWN = /\.(md|markdown)$/i
const PLAIN = /\.txt$/i

/**
 * How a file becomes a note, with its name and extension kept. Markdown and `.txt` work as every note does (title
 * without the extension, which is kept as it is written). Any other file is plain text whose title is the whole
 * name: its file in Drive, if the note is ever sent there, has exactly this name.
 */
export function noteNameFor(fileName: string): { title: string; format: NoteFormat; newFileExtension: string } {
  const name = fileName.normalize('NFC')
  const own = MARKDOWN.exec(name) ?? PLAIN.exec(name)
  if (own) {
    const format: NoteFormat = MARKDOWN.test(name) ? 'markdown' : 'text'
    return { title: sanitizeTitle(name, format) || DEFAULT_TITLE, format, newFileExtension: own[0] }
  }
  const dot = name.lastIndexOf('.')
  // A dot file (".env") or no extension at all: the name is all there is.
  const extension = dot > 0 ? name.slice(dot) : ''
  const base = sanitizeTitle(extension ? name.slice(0, dot) : name, 'text')
  const cleanExtension = sanitizeTitle(extension, 'text')
  // A long name is shortened before its extension, never through it.
  const title = `${base.slice(0, TITLE_MAX_LENGTH - cleanExtension.length).trim()}${cleanExtension}`
  return { title: title || DEFAULT_TITLE, format: 'text', newFileExtension: '' }
}

/**
 * A title no other note has, for a file that keeps its extension in the title: `dados 2.json`, not `dados.json 2`.
 * Other titles are left to the repository, which numbers them in its own way.
 */
export function freeFileTitle(name: ReturnType<typeof noteNameFor>, taken: readonly string[]): string {
  if (name.newFileExtension !== '') return name.title
  const used = new Set(taken.map((t) => t.normalize('NFC').toLocaleLowerCase()))
  if (!used.has(name.title.toLocaleLowerCase())) return name.title
  const dot = name.title.lastIndexOf('.')
  const [base, extension] = dot > 0 ? [name.title.slice(0, dot), name.title.slice(dot)] : [name.title, '']
  for (let n = 2; ; n++) {
    const suffix = ` ${n}${extension}`
    const candidate = `${base.slice(0, TITLE_MAX_LENGTH - suffix.length).trim()}${suffix}`
    if (!used.has(candidate.toLocaleLowerCase())) return candidate
  }
}
