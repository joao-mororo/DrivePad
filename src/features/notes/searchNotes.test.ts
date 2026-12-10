import { expect, it } from 'vitest'
import type { Note } from '@/types/note'
import { searchNotes } from './searchNotes'

const note = (title: string, content: string): Note =>
  ({ id: title, title, content, updatedAt: 0 }) as Note

const notes = [note('Compras', 'pão, leite'), note('Viagem', 'Reservar o hotel em São Paulo'), note('Sao Paulo', '')]

it('ranks title matches before content matches, ignoring accents and case', () => {
  expect(searchNotes(notes, 'são paulo').map((r) => r.note.title)).toEqual(['Sao Paulo', 'Viagem'])
})

it('returns a snippet around the content match', () => {
  const [result] = searchNotes(notes, 'LEITE')
  expect(result.snippet).toBe('pão, leite')
})

it('returns everything for an empty query', () => {
  expect(searchNotes(notes, '  ')).toHaveLength(3)
})
