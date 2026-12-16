import { folderIdOf } from '@/features/folders/folderRules'
import type { Note, NoteFormat } from '@/types/note'
import { formatOf, TITLE_MAX_LENGTH, toFileName } from './noteRules'

/**
 * What the interface calls a note. Only for showing: the name of an existing
 * note is never changed by what is here. Its real file name is `toFileName()`.
 */

const KNOWN_EXTENSIONS = /(\.(md|markdown|txt))+$/i

/** A stored title may still end in an extension (an old text note really called "nota.md"). */
export const displayTitle = (title: string): string => title.replace(KNOWN_EXTENSIONS, '').trim() || title

type NamedNote = Pick<Note, 'id' | 'title' | 'folderId' | 'remoteName' | 'format' | 'newFileExtension'>

/**
 * Names that cannot be `displayTitle`, by note ID: in the same folder, `a.txt`
 * and `a.md` would look the same, so these (and only these) show the file name.
 */
export function ambiguousNames(notes: readonly NamedNote[]): Map<string, string> {
  const groups = new Map<string, NamedNote[]>()
  for (const note of notes) {
    const key = `${folderIdOf(note) ?? ''}/${displayTitle(note.title).normalize('NFC').toLocaleLowerCase()}`
    const group = groups.get(key)
    if (group) group.push(note)
    else groups.set(key, [note])
  }
  const names = new Map<string, string>()
  for (const group of groups.values()) {
    // Files with the very same name are not told apart by an extension.
    if (new Set(group.map(toFileName)).size < 2) continue
    for (const note of group) names.set(note.id, toFileName(note))
  }
  return names
}

/** Room for the number that `uniqueTitle` may add. */
const NUMBER_LENGTH = 5

/** "nota.md" → "nota (cópia)": the suffix goes before any extension left in the title, and always fits. */
export const titleWithSuffix = (title: string, suffix: string): string =>
  `${displayTitle(title).slice(0, TITLE_MAX_LENGTH - suffix.length - 1 - NUMBER_LENGTH).trim()} ${suffix}`

/** Name and kind of file for a copy of `note`: the same extension, at the end, or none if it has none. */
export function copyOf(
  note: Pick<Note, 'title' | 'remoteName' | 'format' | 'newFileExtension'>,
  suffix = '(cópia)',
): { title: string; format: NoteFormat; newFileExtension: string } {
  const extension = /\.(md|markdown|txt)$/i.exec(toFileName(note))?.[0] ?? ''
  const format = extension === '' ? formatOf(note) : /^\.txt$/i.test(extension) ? 'text' : 'markdown'
  return { title: titleWithSuffix(note.title, suffix), format, newFileExtension: extension }
}

/** Titles a new note cannot have: the stored ones and what they look like on screen. */
export const takenNames = (titles: readonly string[]): string[] => [...titles, ...titles.map(displayTitle)]
