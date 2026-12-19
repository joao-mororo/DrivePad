import { blankAssetReferences } from '@/features/assets/assetReferences'
import type { Note } from '@/types/note'
import { displayTitle } from './displayName'
import { formatOf } from './noteRules'

export interface SearchResult {
  note: Note
  /** Text around the first content match, if the match is in the content. */
  snippet: string | null
}

/** Without accents and in lower case: how texts are compared in searches. */
export const normalize = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase()

/**
 * What is searched in a note: its text, without the IDs and widths of the images kept by
 * DrivePad (their descriptions stay). Every position is the same as in the content.
 */
export const searchableContent = (note: Note) => (formatOf(note) === 'markdown' ? blankAssetReferences(note.content) : note.content)

/**
 * Accent- and case-insensitive search. Title matches rank above content
 * matches; within a group the original order (most recent first) is kept.
 * `nameOf`: the name the user sees, which is searched along with the stored title.
 */
export function searchNotes(
  notes: readonly Note[],
  query: string,
  nameOf: (note: Note) => string = (note) => displayTitle(note.title),
): SearchResult[] {
  const q = normalize(query.trim())
  if (!q) return notes.map((note) => ({ note, snippet: null }))
  const byTitle: SearchResult[] = []
  const byContent: SearchResult[] = []
  for (const note of notes) {
    const name = nameOf(note)
    if (normalize(note.title).includes(q) || (name !== note.title && normalize(name).includes(q))) {
      byTitle.push({ note, snippet: null })
      continue
    }
    // NFD normalization can change length; search on a per-char-normalized copy to map indexes back.
    const content = searchableContent(note)
    const folded = Array.from(content, (ch) => normalize(ch).charAt(0) || ch).join('')
    const index = folded.indexOf(q)
    if (index !== -1) {
      const chars = Array.from(content)
      const start = Math.max(0, index - 30)
      const snippet = chars.slice(start, index + q.length + 50).join('').replace(/\s+/g, ' ').trim()
      byContent.push({ note, snippet: (start > 0 ? '…' : '') + snippet })
    }
  }
  return [...byTitle, ...byContent]
}
