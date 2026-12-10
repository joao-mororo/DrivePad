import type { Note } from '@/types/note'

export interface SearchResult {
  note: Note
  /** Text around the first content match, if the match is in the content. */
  snippet: string | null
}

const normalize = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase()

/**
 * Accent- and case-insensitive search. Title matches rank above content
 * matches; within a group the original order (most recent first) is kept.
 */
export function searchNotes(notes: readonly Note[], query: string): SearchResult[] {
  const q = normalize(query.trim())
  if (!q) return notes.map((note) => ({ note, snippet: null }))
  const byTitle: SearchResult[] = []
  const byContent: SearchResult[] = []
  for (const note of notes) {
    if (normalize(note.title).includes(q)) {
      byTitle.push({ note, snippet: null })
      continue
    }
    // NFD normalization can change length; search on a per-char-normalized copy to map indexes back.
    const content = note.content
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
