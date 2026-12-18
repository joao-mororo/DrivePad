import { describe, expect, it } from 'vitest'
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

describe('images kept by DrivePad', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const image = `Veja ![Planta da casa](drivepad-asset:${ID}#w=400) aqui`
  const markdown = (content: string) => ({ ...note('Obra', content), format: 'markdown' }) as Note
  const snippets = (query: string, content: string) => searchNotes([markdown(content)], query).map((r) => r.snippet)

  it('are found by their description, which is what is shown', () => {
    expect(snippets('planta', image)).toEqual(['Veja Planta da casa'])
    expect(snippets('aqui', image)).toEqual(['…aqui'])
  })
  it.each([ID, ID.slice(0, 8), 'd9cb', 'drivepad-asset', 'w=400', '400'])('are not found by %s', (query) => expect(snippets(query, image)).toEqual([]))
  it('external addresses, and text that only looks like a reference, are searched as before', () => {
    expect(snippets('exemplo.com', '![a](https://exemplo.com/400.png)')).toEqual(['![a](https://exemplo.com/400.png)'])
    expect(snippets(ID, `\`${image}\``)).toHaveLength(1)
    expect(searchNotes([note('Texto simples', image)], ID)).toHaveLength(1)
  })
})
