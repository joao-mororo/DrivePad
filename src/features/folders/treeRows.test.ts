import { describe, expect, it } from 'vitest'
import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'
import { treeRows } from './treeRows'

const folder = (id: string, parentId: string | null = null, name = id) => ({ id, name, parentId }) as Folder
const note = (id: string, folderId?: string | null) => ({ id, title: id, folderId }) as Note
const show = (...args: Parameters<typeof treeRows>) =>
  treeRows(...args).map((row) => `${'  '.repeat(row.depth)}${row.type === 'folder' ? `[${row.folder.name}] ${row.count}` : row.note.id}`)

const folders = [folder('Estudos'), folder('Bíblia', 'Estudos'), folder('Arquivo')]
const notes = [note('recente', null), note('Gênesis', 'Bíblia'), note('Teologia', 'Estudos'), note('antiga')]

describe('treeRows', () => {
  it('folders first, by name; then the notes, in the order given', () => {
    expect(show(folders, notes, new Set())).toEqual(['[Arquivo] 0', '[Estudos] 2', 'recente', 'antiga'])
  })

  it('shows only what is inside expanded folders, and counts subfolders', () => {
    expect(show(folders, notes, new Set(['Estudos']))).toEqual(['[Arquivo] 0', '[Estudos] 2', '  [Bíblia] 1', '  Teologia', 'recente', 'antiga'])
    // Expanded inside a collapsed one: remembered, not shown.
    expect(show(folders, notes, new Set(['Bíblia']))).toHaveLength(4)
  })

  it('numbers and accents are ordered as people expect', () => {
    const named = ['Aula 10', 'aula 2', 'Época', 'Zebra'].map((name, i) => folder(String(i), null, name)).reverse()
    expect(show(named, [], new Set())).toEqual(['[aula 2] 0', '[Aula 10] 0', '[Época] 0', '[Zebra] 0'])
  })

  it('a note in a folder that does not exist, or is unreachable, shows in the root', () => {
    const broken = [folder('a', 'b'), folder('b', 'a'), folder('órfã', 'sumiu')]
    expect(show(broken, [note('1', 'a'), note('2', 'sumiu'), note('3', 'órfã')], new Set(['a', 'b']))).toEqual(['1', '2', '3'])
  })

  it('marks the innermost visible folder that holds the open note', () => {
    const holding = (expanded: string[]) =>
      treeRows(folders, notes, new Set(expanded), 'Gênesis').flatMap((r) => (r.type === 'folder' && r.holdsActive ? [r.folder.id] : []))
    expect(holding([])).toEqual(['Estudos'])
    expect(holding(['Estudos'])).toEqual(['Bíblia'])
    expect(holding(['Estudos', 'Bíblia'])).toEqual([])
  })

  it('thousands of levels and of notes do not overflow the stack', () => {
    const deep = Array.from({ length: 5000 }, (_, i) => folder(`f${i}`, i ? `f${i - 1}` : null))
    const many = Array.from({ length: 5000 }, (_, i) => note(`n${i}`, `f${i}`))
    const rows = treeRows(deep, many, new Set(deep.map((f) => f.id)))
    expect(rows).toHaveLength(10_000)
    expect(rows[0]).toMatchObject({ count: 5000 })
  })
})
