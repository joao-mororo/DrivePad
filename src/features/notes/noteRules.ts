/**
 * Pure business rules for notes. No I/O here: easy to test and reuse
 * from both the UI and the sync engine.
 */

export const DEFAULT_TITLE = 'Sem título'
export const TITLE_MAX_LENGTH = 120
export const FILE_EXTENSION = '.txt'

// Characters that are invalid in file names on Windows (and awkward elsewhere).
// eslint-disable-next-line no-control-regex
const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/i

export type TitleValidation =
  | { ok: true; title: string }
  | { ok: false; error: string }

/** Normalizes user input into a title that is safe to use as `${title}.txt`. */
export function sanitizeTitle(raw: string): string {
  let title = raw.replace(INVALID_FILENAME_CHARS, ' ').replace(/\s+/g, ' ').trim()
  if (title.toLowerCase().endsWith(FILE_EXTENSION)) {
    title = title.slice(0, -FILE_EXTENSION.length).trim()
  }
  // Trailing dots are stripped by Windows when saving files.
  title = title.replace(/\.+$/, '').trim()
  return title.slice(0, TITLE_MAX_LENGTH).trim()
}

export function validateTitle(
  raw: string,
  existingTitles: readonly string[],
  currentTitle?: string,
): TitleValidation {
  const title = sanitizeTitle(raw)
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
export function uniqueTitle(base: string, existingTitles: readonly string[]): string {
  const taken = new Set(existingTitles.map((t) => t.toLocaleLowerCase()))
  const clean = sanitizeTitle(base) || DEFAULT_TITLE
  if (!taken.has(clean.toLocaleLowerCase())) return clean
  for (let n = 2; ; n++) {
    const candidate = `${clean} ${n}`
    if (!taken.has(candidate.toLocaleLowerCase())) return candidate
  }
}

export function toFileName(title: string): string {
  return `${title}${FILE_EXTENSION}`
}

/** Title for a file name coming from Drive (renamed there, or downloaded). */
export function titleFromFileName(name: string): string {
  return sanitizeTitle(name) || DEFAULT_TITLE
}
