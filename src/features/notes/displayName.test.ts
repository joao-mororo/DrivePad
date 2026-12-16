import { describe, expect, it } from 'vitest'
import type { Note } from '@/types/note'
import { ambiguousNames, copyOf, displayTitle, takenNames } from './displayName'
import { TITLE_MAX_LENGTH, uniqueTitle } from './noteRules'
import { searchNotes } from './searchNotes'

const note = (id: string, title: string, remoteName: string | null, format: Note['format'], folderId: string | null = null) =>
  ({ id, title, remoteName, format, folderId, content: '' }) as Note

describe('displayTitle', () => {
  it.each([
    ['nota', 'nota'],
    ['nota.md', 'nota'],
    ['Nota.MARKDOWN', 'Nota'],
    ['nota.md.txt', 'nota'],
    ['v1.2', 'v1.2'],
    ['script.js', 'script.js'],
    ['guia md', 'guia md'],
    ['.md', '.md'],
  ])('%s → %s', (title, shown) => expect(displayTitle(title)).toBe(shown))
})

describe('ambiguousNames', () => {
  it('gives the file name only to notes that would look the same in the same folder', () => {
    const names = ambiguousNames([
      note('1', 'a', 'a.txt', 'text'),
      note('2', 'A', 'A.md', 'markdown'),
      note('3', 'a', 'a.md', 'markdown', 'f'),
      note('4', 'b', null, 'markdown'),
      note('5', 'c.md', 'c.md.txt', 'text', 'f'),
      note('6', 'c', null, 'markdown', 'f'),
    ])
    expect(Object.fromEntries(names)).toEqual({ 1: 'a.txt', 2: 'A.md', 5: 'c.md.txt', 6: 'c.md' })
  })

  it('files with the very same name stay without an extension', () => {
    expect(ambiguousNames([note('1', 'a', 'a.md', 'markdown'), note('2', 'a', 'a.md', 'markdown')]).size).toBe(0)
  })
})

it('the search finds both the stored title and the name on screen', () => {
  const notes = [note('1', 'antiga.md', null, 'text'), note('2', 'lista', 'lista.txt', 'text')]
  const ids = (query: string) => searchNotes(notes, query, (n) => (n.id === '2' ? 'lista.txt' : displayTitle(n.title))).map((r) => r.note.id)
  expect(ids('antiga')).toEqual(['1'])
  expect(ids('antiga.md')).toEqual(['1'])
  expect(ids('lista.txt')).toEqual(['2'])
})

describe('copies', () => {
  it('a copy of a copy, long names and names taken only on screen', () => {
    const source = { title: 'x'.repeat(120), remoteName: null, format: 'text' as const }
    const { title } = copyOf(source)
    expect(title.length).toBeLessThanOrEqual(TITLE_MAX_LENGTH)
    expect(title.endsWith(' (cópia)')).toBe(true)
    expect(uniqueTitle(title, [title]).length).toBeLessThanOrEqual(TITLE_MAX_LENGTH)
    expect(copyOf({ title: 'a (cópia)', remoteName: 'a (cópia).markdown', format: 'markdown' })).toEqual({
      title: 'a (cópia) (cópia)',
      format: 'markdown',
      newFileExtension: '.markdown',
    })
    // An old note stored as "nota (cópia).md" looks the same as the new one would.
    expect(uniqueTitle('nota (cópia)', takenNames(['nota (cópia).md']))).toBe('nota (cópia) 2')
  })
})
