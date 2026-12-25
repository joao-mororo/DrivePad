import { describe, expect, it, vi } from 'vitest'
import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'
import { COMMANDS, isNoteCommand, NOTE_COMMANDS, OPEN_NOTE, type CommandContext, type GeneralCommand } from './commands'
import { moveDestinations } from '@/features/folders/moveDestinations'
import { treeRows } from '@/features/folders/treeRows'
import { highlight, sourceIndex } from './match'
import { createPaletteSearch, destinationSections, noteActionSections, parseQuery, type PaletteData, type PaletteItem } from './paletteSections'

const note = (title: string, content = '', folderId: string | null = null): Note => ({ id: title, title, content, folderId }) as Note
const folder = (id: string, name: string, parentId: string | null = null): Folder => ({ id, name, parentId }) as Folder
const data = (notes: Note[], folders: Folder[] = [], more: Partial<PaletteData> = {}): PaletteData => ({
  notes,
  folders: new Map(folders.map((f) => [f.id, f])),
  commands: COMMANDS,
  recentIds: [],
  recentCommandIds: [],
  activeNote: null,
  previousNote: null,
  nameOf: (n) => n.title,
  ...more,
})
const label = (item: PaletteItem) => (item.type === 'note' ? item.name : item.type === 'folder' ? item.folder.name : item.type === 'destination' ? item.destination.name : item.command.name)
const found = (query: string, d: PaletteData) =>
  Object.fromEntries(createPaletteSearch().sections(query, d).map((s) => [s.title, s.items.map(label)]))
const notesFound = (query: string, d: PaletteData) => found(query, d)['Anotações'] ?? []

describe('search', () => {
  it('finds by title, ignoring accents and case', () => {
    expect(notesFound('SAO joao', data([note('Festa de São João'), note('Compras')]))).toEqual(['Festa de São João'])
  })

  it('finds by content and shows the text around it', () => {
    const d = data([note('Viagem', `${'á'.repeat(100)} reservar o hotel\nem São Paulo`), note('Compras')])
    const [section] = createPaletteSearch().sections('sao paulo', d)
    expect(section.items).toHaveLength(1)
    expect(section.items[0]).toMatchObject({ name: 'Viagem', snippet: expect.stringMatching(/^….*reservar o hotel em São Paulo$/) })
  })

  it('finds notes and folders by the name of the folder, and shows the path', () => {
    const folders = [folder('e', 'Estudos'), folder('b', 'Bíblia', 'e')]
    const d = data([note('Gênesis', '', 'b'), note('Compras')], folders)
    expect(found('biblia', d)).toMatchObject({ Anotações: ['Gênesis'], Pastas: ['Bíblia'] })
    expect(createPaletteSearch().sections('biblia', d).flatMap((s) => s.items)).toContainEqual(expect.objectContaining({ type: 'note', path: 'Estudos / Bíblia' }))
    // A subfolder is not a result only for being inside.
    expect(found('estudos', d)).toMatchObject({ Anotações: ['Gênesis'], Pastas: ['Estudos'] })
  })

  it('the words may be incomplete, in any order, and in different places', () => {
    const title = 'Pequeno demais para ser usado por Deus?'
    const folders = [folder('p', 'Pregações'), folder('a', 'Adolescentes', 'p')]
    expect(notesFound('preg adolescentes', data([note('Outra'), note(title, '', 'a')], folders))).toEqual([title])
    expect(notesFound('preg adolescentes', data([note(title, 'Culto dos adolescentes', 'p')], folders))).toEqual([title])
    expect(notesFound('deus pequeno', data([note(title)]))).toEqual([title])
    expect(notesFound('pequeno inexistente', data([note(title)]))).toEqual([])
  })

  it.each(['comprsa', 'conpras', 'cmpras', 'compars'])('forgives typing mistakes: %s', (typed) => {
    expect(notesFound(typed, data([note('Lista de compras'), note('Viagem')]))).toEqual(['Lista de compras'])
  })

  it('does not guess numbers', () => {
    expect(notesFound('2024', data([note('Metas 2025')]))).toEqual([])
  })

  it('title first, then folder, then content, then what only resembles', () => {
    const d = data(
      [note('Caza'), note('No texto', 'minha casa'), note('Na pasta', '', 'c'), note('Descasar'), note('A casa nova'), note('Casa')],
      [folder('c', 'Casa')],
    )
    expect(notesFound('casa', d)).toEqual(['Casa', 'A casa nova', 'Descasar', 'Na pasta', 'No texto', 'Caza'])
  })

  it('a command found by name comes before notes that only mention it', () => {
    const d = data([note('Diário', 'mudei o tema hoje')])
    expect(Object.keys(found('tema', d))).toEqual(['Ações', 'Anotações'])
    expect(Object.keys(found('tema', data([note('Tema da redação')])))).toEqual(['Anotações', 'Ações'])
  })

  it('finds commands by other words, and nothing when there is nothing', () => {
    expect(found('preferencias', data([]))).toEqual({ Ações: ['Configurações'] })
    expect(createPaletteSearch().sections('xyzw', data([note('Compras')]))).toEqual([])
  })

  it('sees the new text of a note that changed', () => {
    const search = createPaletteSearch()
    expect(search.sections('leite', data([note('Compras', 'pão')]))).toEqual([])
    expect(search.sections('leite', data([note('Compras', 'pão e leite')]))).toHaveLength(1)
  })
})

describe('before typing', () => {
  it('recent ones in order of opening, then other notes, then actions; deleted ones are skipped', () => {
    const d = data([note('A', 'texto  do\nA'), note('B'), note('C')], [], { recentIds: ['C', 'deleted', 'B'] })
    expect(found('', d)).toEqual({ Recentes: ['C', 'B'], Anotações: ['A'], Ações: COMMANDS.filter((c) => !isNoteCommand(c)).map((c) => c.name) })
    expect(createPaletteSearch().sections('', d)[1].items[0]).toMatchObject({ snippet: 'texto do A' })
  })

  it('never lists everything', () => {
    const many = Array.from({ length: 500 }, (_, i) => note(`nota ${i}`))
    const all = createPaletteSearch().sections('', data(many, [], { recentIds: many.slice(0, 20).map((n) => n.id) }))
    expect(all.filter((s) => s.title !== 'Ações').flatMap((s) => s.items).length).toBeLessThanOrEqual(12)
    expect(notesFound('nota', data(many)).length).toBeLessThanOrEqual(30)
  })
})

describe('highlight', () => {
  it('marks the original text, accents included', () => {
    expect(highlight('São João', ['joao'])).toEqual([{ text: 'São ', hit: false }, { text: 'João', hit: true }])
    expect(highlight('e\u0301 João', ['joao']).at(-1)).toEqual({ text: 'João', hit: true })
  })
  it('finds where a normalized position is', () => {
    const text = 'a\u0303\u0301 😀 fim'
    expect(text.slice(sourceIndex(text, 'a 😀 '.length))).toBe('fim')
  })
})

describe('commands', () => {
  const context = (over: Partial<CommandContext> = {}): CommandContext => ({
    createNote: vi.fn(async () => true),
    openFile: vi.fn(async () => true),
    hasPreviousNote: true,
    openPreviousNote: vi.fn(async () => true),
    createFolder: vi.fn(async () => true),
    openSettings: vi.fn(async () => true),
    theme: 'light',
    setTheme: vi.fn(async () => true),
    editorMode: 'visual',
    setEditorMode: vi.fn(async () => true),
    canSync: true,
    syncNow: vi.fn(async () => true),
    ...over,
  })
  const command = (id: string) => COMMANDS.find((c) => c.id === id)! as GeneralCommand

  it('have unique IDs', () => {
    expect(new Set(COMMANDS.map((c) => c.id)).size).toBe(COMMANDS.length)
  })

  it.each([
    ['note.create', 'createNote', []],
    ['note.previous', 'openPreviousNote', []],
    ['folder.create', 'createFolder', []],
    ['settings.open', 'openSettings', []],
    ['theme.toggle', 'setTheme', ['dark']],
    ['editor.visual', 'setEditorMode', ['visual']],
    ['editor.markdown', 'setEditorMode', ['markdown']],
    ['sync.now', 'syncNow', []],
  ] as const)('%s uses the action the app already has', (id, action, args) => {
    const c = context()
    command(id).run(c)
    expect(c[action]).toHaveBeenCalledExactlyOnceWith(...args)
  })

  it('the theme goes back, the current mode is marked, and sync needs an account', () => {
    const c = context({ theme: 'dark', editorMode: 'markdown' })
    command('theme.toggle').run(c)
    expect(c.setTheme).toHaveBeenCalledWith('light')
    expect([command('editor.visual').active!(c), command('editor.markdown').active!(c)]).toEqual([false, true])
    expect(command('sync.now').available!({ canSync: false, hasPreviousNote: true })).toBe(false)
    expect(command('note.previous').available!({ canSync: true, hasPreviousNote: false })).toBe(false)
  })
})

describe('prefixes', () => {
  const folders = [folder('e', 'Estudos'), folder('s', 'Sermões', 'e')]
  const d = data([note('Sermão do monte', 'tema'), note('Estudos de caso')], folders)

  it.each([
    ['> tema escuro', { mode: 'commands', text: ' tema escuro' }],
    ['@sermão', { mode: 'notes', text: 'sermão' }],
    ['  # estudos', { mode: 'folders', text: ' estudos' }],
    ['sermão @ > #', { mode: 'all', text: 'sermão @ > #' }],
    ['', { mode: 'all', text: '' }],
  ])('%j', (query, parsed) => expect(parseQuery(query)).toEqual(parsed))

  it('> finds only commands, by their other words too', () => {
    expect(found('> tema escuro', d)).toEqual({ Ações: ['Alternar tema'] })
    expect(found('> sermao', d)).toEqual({})
  })
  it('@ finds only notes, with the same order and tolerance', () => {
    expect(found('@ estudos', d)).toEqual({ Anotações: ['Estudos de caso'] })
    expect(found('@ tema', d)).toEqual({ Anotações: ['Sermão do monte'] })
    expect(found('@ srmao', d)).toEqual({ Anotações: ['Sermão do monte'] })
  })
  it('# finds only folders', () => {
    expect(found('# estudos', d)).toEqual({ Pastas: ['Estudos'] })
    expect(found('# semoes', d)).toEqual({ Pastas: ['Sermões'] })
  })
  it('without one, everything is searched as before', () => {
    expect(found('estudos', d)).toEqual({ Anotações: ['Estudos de caso'], Pastas: ['Estudos'] })
  })
  it('alone, they list that kind of thing', () => {
    const more = { ...d, recentIds: ['Estudos de caso'], recentCommandIds: ['sync.now'], activeNote: d.notes[0] }
    expect(found('#', more)).toEqual({ Pastas: ['Estudos', 'Sermões'] })
    expect(found('@ ', more)).toEqual({ Recentes: ['Estudos de caso'], Anotações: ['Sermão do monte'] })
    expect(found('>', more)).toEqual({ 'Comandos recentes': ['Sincronizar agora'], Ações: COMMANDS.filter((c) => c.id !== 'sync.now').map((c) => c.name) })
  })
})

describe('recent commands', () => {
  it('a few, after the notes, and not repeated among the others; unknown ones are skipped', () => {
    const d = data([note('A')], [], { recentIds: ['A'], recentCommandIds: ['gone', 'theme.toggle', 'note.move', 'sync.now', 'note.create'], activeNote: note('A') })
    const all = found('', d)
    expect(Object.keys(all)).toEqual(['Recentes', 'Comandos recentes', 'Ações'])
    expect(all['Comandos recentes']).toEqual(['Alternar tema', 'Mover para…', 'Sincronizar agora'])
    expect(all['Ações']).not.toContain('Alternar tema')
  })
})

describe('actions of a note', () => {
  it('looked for in the general search, say which note they are about', () => {
    const [section] = createPaletteSearch().sections('renomear', data([], [], { activeNote: note('Diário') }))
    expect(section.items).toEqual([expect.objectContaining({ command: expect.objectContaining({ id: 'note.rename' }), detail: 'Diário' })])
  })
  it('can be filtered', () => {
    const all = [OPEN_NOTE, ...NOTE_COMMANDS]
    expect(noteActionSections('', all)[0].items.map(label)).toEqual(['Abrir', 'Abrir em nova aba', 'Renomear', 'Duplicar', 'Mover para…', 'Excluir…'])
    expect(noteActionSections('apagar', all)[0].items.map(label)).toEqual(['Excluir…'])
    expect(noteActionSections('xyz', all)).toEqual([])
  })
  it('destinations: the hierarchy, or the best matches with their paths', () => {
    const folders = [folder('e', 'Estudos'), folder('b', 'Bíblia', 'e')].map((f) => ({ ...f, accountId: null }))
    const map = new Map(folders.map((f) => [f.id, f]))
    const places = moveDestinations({ ...note('A', '', 'b'), accountId: null }, folders, map)
    const show = (query: string) => destinationSections(query, places, map).flatMap((s) => s.items).map((i) => i.type === 'destination' && [i.destination.name, i.destination.depth, i.path, i.destination.error])
    expect(show('')).toEqual([['Raiz', 0, null, null], ['Estudos', 1, null, null], ['Bíblia', 2, null, 'A anotação já está aqui.']])
    expect(show('biblia')).toEqual([['Bíblia', 0, 'Estudos', 'A anotação já está aqui.']])
    expect(show('raiz')).toEqual([['Raiz', 0, null, null]])
  })
})

describe('where each note is', () => {
  const tree = [folder('t', 'Trabalho'), folder('p', 'Projetos', 't'), folder('d', 'DrivePad', 'p')]
  const paths = (folders: Folder[], ...ids: (string | null)[]) =>
    createPaletteSearch().sections('@plano', data(ids.map((id) => note('Plano', '', id)), folders)).flatMap((s) => s.items).map((i) => i.type === 'note' && i.path)

  it('the whole path, from the top; the root has a name', () => {
    expect(paths(tree, null, 't', 'd')).toEqual(['Raiz', 'Trabalho', 'Trabalho / Projetos / DrivePad'])
  })
  it('is there before typing too', () => {
    const all = createPaletteSearch().sections('', data([note('A', '', 'p'), note('B')], tree, { recentIds: ['A'] })).flatMap((s) => s.items)
    expect(all.flatMap((i) => (i.type === 'note' ? [i.path] : []))).toEqual(['Trabalho / Projetos', 'Raiz'])
  })
  it('notes from before folders are in the root', () => {
    expect(paths(tree, undefined as unknown as null)).toEqual(['Raiz'])
  })
  it.each([
    ['the folder is gone', tree, 'gone'],
    ['a folder on the way is gone', tree.filter((f) => f.id !== 'p'), 'd'],
    ['the top one is gone', tree.filter((f) => f.id !== 't'), 'd'],
    ['folders in a cycle', [folder('a', 'A', 'b'), folder('b', 'B', 'a')], 'a'],
    ['a folder inside itself', [folder('a', 'A', 'a')], 'a'],
  ])('%s: in the root, as in the sidebar', (_, folders, id) => {
    expect(paths(folders, id)).toEqual(['Raiz'])
    const rows = treeRows(folders, [note('Plano', '', id)], new Set(folders.map((f) => f.id)))
    expect(rows.find((r) => r.type === 'note')).toMatchObject({ depth: 0 })
  })
  it('does not change what is found, nor the order', () => {
    const d = data([note('Um', 'raiz forte'), note('Dois'), note('Trabalho')], tree)
    expect(notesFound('raiz', d)).toEqual(['Um']) // the name of the root is not searched
    expect(notesFound('trabalho', d)).toEqual(['Trabalho'])
  })
})
