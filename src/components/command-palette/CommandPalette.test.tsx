// @vitest-environment jsdom
import '@/test/dom'
import { EditorView } from '@codemirror/view'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@/app/providers/ThemeProvider'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { FolderDialogs } from '@/components/folders/FolderDialogs'
import { Sidebar } from '@/components/layout/Sidebar'
import { TopBar } from '@/components/layout/TopBar'
import { QuickOpenDialog } from '@/components/notes/QuickOpenDialog'
import { SettingsDialog } from '@/components/settings/SettingsDialog'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { db } from '@/database/db'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'
import { foldersRepository } from '@/services/storage/foldersRepository'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { EditorMode } from '@/types/settings'
import { CommandPalette } from './CommandPalette'

// The real screen over the real repositories: only layout is missing in jsdom.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  useKeyboardShortcuts()
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.folders.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const tick = (ms = 10) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
async function waitFor(check: () => unknown, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}
async function render(mode: EditorMode = 'markdown') {
  await settingsRepository.updatePreferences({ editorMode: mode })
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root.render(
      <ThemeProvider>
        <TooltipProvider>
          <WorkspaceProvider>
            <TopBar />
            <Sidebar />
            <NoteEditor />
            <CommandPalette />
            <QuickOpenDialog />
            <FolderDialogs />
            <SettingsDialog />
            <Probe />
            <Toaster />
          </WorkspaceProvider>
        </TooltipProvider>
      </ThemeProvider>,
    ),
  )
  await waitFor(() => ws.ready && ws.activeNote !== undefined && (mode === 'visual' ? cm() : textarea()), 'the workspace')
}
const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')
const cm = () => {
  const el = document.querySelector<HTMLElement>('.cm-editor')
  return el && EditorView.findFromDOM(el)
}
const field = () => document.querySelector<HTMLInputElement>('[aria-controls=command-palette-results]')
const options = () => [...document.querySelectorAll<HTMLElement>('#command-palette-results [role=option]')]
const option = (text: string) => options().find((o) => o.textContent!.includes(text))!
const selected = () => options().findIndex((o) => o.getAttribute('aria-selected') === 'true')
const section = (title: string) => [...document.querySelectorAll(`[role=group][aria-label="${title}"] [role=option]`)].map((o) => o.textContent!)

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => void document.activeElement!.dispatchEvent(event))
  return event
}
const ctrlK = (init: KeyboardEventInit = {}) => press('k', { ctrlKey: true, keyCode: 75, ...init })
async function open() {
  await ctrlK()
  await waitFor(() => field() && document.activeElement === field(), 'the palette')
}
const closed = () => waitFor(() => !document.querySelector('[role=dialog]'), 'the palette to close')
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value)
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function run(query: string) {
  await open()
  await type(query)
  await press('Enter')
}
function write(text: string) {
  const el = textarea()!
  el.setRangeText(text, el.value.length, el.value.length, 'end')
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
const folder = async (name: string, parentId: string | null = null) => {
  const made = await foldersRepository.create({ name, parentId })
  if (!made.ok) throw new Error(made.error)
  return made.value.id
}
const recent = async () => (await settingsRepository.load()).preferences.recentNoteIds

describe('opening and closing', () => {
  it('Ctrl+K opens it from the editor with the field focused, and closes it giving the focus back', async () => {
    await notesRepository.create({ content: 'texto' })
    await render()
    textarea()!.focus()
    textarea()!.setSelectionRange(2, 2)
    const event = await ctrlK()
    expect(event.defaultPrevented).toBe(true)
    await waitFor(() => document.activeElement === field(), 'the field')
    await ctrlK()
    await closed()
    await waitFor(() => document.activeElement === textarea(), 'the editor to have the focus')
    expect([textarea()!.selectionStart, textarea()!.value]).toEqual([2, 'texto'])
  })

  it('Escape closes it', async () => {
    await render()
    textarea()!.focus()
    await open()
    await press('Escape')
    await closed()
    await waitFor(() => document.activeElement === textarea(), 'the editor to have the focus')
  })

  it('holding the keys does not make it blink, and other combinations are not for it', async () => {
    await render()
    await ctrlK({ shiftKey: true })
    await ctrlK({ altKey: true })
    await ctrlK({ ctrlKey: false, metaKey: true })
    expect(ws.dialog).toBeNull()
    await open()
    await ctrlK({ repeat: true })
    expect(ws.dialog).toEqual({ type: 'command-palette' })
  })

  it('does not open over another window, and the other shortcuts still work', async () => {
    await render()
    await press('o', { ctrlKey: true })
    expect(ws.dialog).toEqual({ type: 'quick-open' })
    await ctrlK()
    expect(ws.dialog).toEqual({ type: 'quick-open' })
    await act(async () => ws.setDialog(null))
    await closed()
    await press('f', { ctrlKey: true })
    expect(ws.findOpen).toBe(true)
    // With the palette open, they are not run behind it.
    await open()
    await press('o', { ctrlKey: true })
    expect(ws.dialog).toEqual({ type: 'command-palette' })
  })

  it('on a phone there is a button for it', async () => {
    const real = window.matchMedia
    vi.stubGlobal('matchMedia', (query: string) => ({ ...real(query), matches: query.includes('max-width'), addEventListener() {}, removeEventListener() {} }))
    await render()
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Buscar e executar comandos"]')!.click())
    await waitFor(() => field(), 'the palette')
  })
})

describe('in the visual editor', () => {
  const select = (anchor: number, head = anchor) =>
    act(async () => {
      cm()!.focus()
      cm()!.dispatch({ selection: { anchor, head } })
    })
  const linkDialog = () => [...document.querySelectorAll('[role=dialog]')].some((d) => /link/i.test(d.textContent!))

  it('with only the caret, Ctrl+K opens the palette', async () => {
    await notesRepository.create({ content: 'um texto' })
    await render('visual')
    await select(3)
    await open()
    expect(linkDialog()).toBe(false)
    await press('Escape')
    await waitFor(() => document.activeElement === cm()!.contentDOM, 'the editor to have the focus')
    expect([cm()!.state.selection.main.head, cm()!.state.doc.toString()]).toEqual([3, 'um texto'])
  })

  it.each([
    ['with text selected', 'um texto', 0, 2],
    ['on a link', 'um [site](https://exemplo.com)', 5, 5],
  ])('%s, it is still the link', async (_, content, from, to) => {
    await notesRepository.create({ content })
    await render('visual')
    await select(from, to)
    await ctrlK()
    await waitFor(linkDialog, 'the link dialog')
    expect(ws.dialog).toBeNull()
    await ctrlK() // typing the address: not for the app either
    expect(field()).toBeNull()
  })
})

describe('results', () => {
  it('arrows go through them, around the ends, and Enter opens the selected one', async () => {
    const a = await notesRepository.create({ title: 'Zeta um', content: '' })
    await notesRepository.create({ title: 'Zeta dois', content: '' })
    await render()
    await open()
    await type('zeta')
    await waitFor(() => options().length === 2, 'the results')
    expect(selected()).toBe(0)
    await press('ArrowDown')
    expect(selected()).toBe(1)
    expect(field()!.getAttribute('aria-activedescendant')).toBe(options()[1].id)
    await press('ArrowDown')
    expect(selected()).toBe(0)
    await press('ArrowUp')
    expect(selected()).toBe(1)
    await press('ArrowUp')
    const target = options()[0].textContent!.includes('Zeta um') ? 0 : 1
    if (target === 1) await press('ArrowDown')
    await press('Enter')
    await closed()
    await waitFor(() => ws.activeNote?.id === a.id, 'the note to open')
  })

  it('says when there is nothing, and Enter then does nothing', async () => {
    await render()
    await open()
    await type('xyzw')
    await waitFor(() => document.body.textContent!.includes('Nenhum resultado encontrado.'), 'the message')
    await press('Enter')
    expect(ws.dialog).toEqual({ type: 'command-palette' })
  })

  it('opens a note inside folders and shows where it is', async () => {
    const note = await notesRepository.create({ title: 'Gênesis', content: '' })
    await notesRepository.move(note.id, await folder('Bíblia', await folder('Estudos')))
    await notesRepository.create({ title: 'Solta', content: '' })
    await render()
    await run('genesis')
    await waitFor(() => ws.activeNote?.id === note.id, 'the note to open')
    await waitFor(() => document.querySelector(`nav [data-drag="note:${note.id}"]`), 'the folders to open')
    await waitFor(() => document.activeElement === textarea(), 'the editor to have the focus')
  })

  it.each([true, false])('a folder is shown in the sidebar (open before: %s)', async (sidebarOpen) => {
    const parent = await folder('Estudos')
    const id = await folder('Bíblia', parent)
    await settingsRepository.updatePreferences({ sidebarOpen, expandedFolders: sidebarOpen ? [parent] : [] })
    await render()
    await waitFor(() => ws.folders.map.size === 2, 'the folders')
    await run('biblia')
    await waitFor(() => document.activeElement?.getAttribute('data-drag') === `folder:${id}`, 'the folder to have the focus')
    await closed()
    await tick(200)
    expect(document.activeElement!.getAttribute('data-drag')).toBe(`folder:${id}`)
    expect(document.activeElement!.getAttribute('aria-expanded')).toBe('true')
  })
})

describe('nothing typed is lost', () => {
  it('opening and closing it changes nothing in the note, and saves only once', async () => {
    const note = await notesRepository.create({ content: 'um' })
    await render()
    textarea()!.focus()
    write(' dois')
    await open()
    await type('qualquer coisa')
    await press('Escape')
    await closed()
    await act(() => ws.saveNow())
    expect(await notesRepository.get(note.id)).toMatchObject({ content: 'um dois', localVersion: note.localVersion + 1 })
    expect(textarea()!.value).toBe('um dois')
    expect(await db.syncQueue.count()).toBe(1)
  })

  it('opening another note right after typing saves the first one', async () => {
    const other = await notesRepository.create({ title: 'Outra', content: 'x' })
    const note = await notesRepository.create({ title: 'Primeira', content: 'um' })
    await render()
    await act(async () => ws.openNote(note.id))
    await waitFor(() => textarea()!.value === 'um', 'the first note')
    write(' dois')
    await run('outra')
    await waitFor(() => textarea()!.value === 'x', 'the other note')
    expect((await notesRepository.get(note.id))!.content).toBe('um dois')
    expect((await notesRepository.get(other.id))!.content).toBe('x')
  })
})

describe('commands', () => {
  it('Nova anotação creates one note and opens it', async () => {
    const note = await notesRepository.create({ content: 'um' })
    await render()
    await open()
    await type('nova anot')
    await press('Enter')
    await press('Enter')
    await waitFor(() => ws.activeNote && ws.activeNote.id !== note.id, 'the new note')
    expect(await db.notes.count()).toBe(2)
  })

  it('Nova pasta asks for the name in the usual window', async () => {
    await render()
    await run('nova pasta')
    const name = () => document.querySelector<HTMLInputElement>('[aria-label="Nome da pasta"]')
    await waitFor(() => name(), 'the window')
    await tick(200)
    expect(document.activeElement).toBe(name())
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name(), 'Estudos')
      name()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => document.querySelector('form')!.requestSubmit())
    await waitFor(async () => (await foldersRepository.listActive()).some((f) => f.name === 'Estudos'), 'the folder')
  })

  it('settings, theme and editing mode', async () => {
    await notesRepository.create({ content: 'um' })
    await render()
    await run('alternar tema')
    await waitFor(async () => (await settingsRepository.load()).theme === 'dark', 'the dark theme')
    await waitFor(() => document.documentElement.classList.contains('dark'), 'the dark colors')
    await closed()
    textarea()!.focus()
    await run('modo visual')
    await waitFor(() => cm()?.state.doc.toString() === 'um', 'the visual editor')
    await closed()
    await run('modo markdown')
    await waitFor(() => textarea()?.value === 'um', 'the source editor')
    await closed()
    await run('configuracoes')
    await waitFor(() => ws.dialog?.type === 'settings', 'the settings')
  })

  it('without an account there is nothing to sync', async () => {
    await render()
    await open()
    expect(section('Ações')).toHaveLength(7)
    expect(section('Ações').join()).not.toContain('Sincronizar')
  })
})

describe('recent notes', () => {
  it('lists them by last opening, also after a reload, and leaves out deleted ones', async () => {
    const [a, b, c] = [
      await notesRepository.create({ title: 'Nota A', content: '' }),
      await notesRepository.create({ title: 'Nota B', content: '' }),
      await notesRepository.create({ title: 'Nota C', content: '' }),
    ]
    await render()
    for (const { id } of [a, b, c, a]) {
      await act(async () => ws.openNote(id))
      await waitFor(async () => (await recent())[0] === id, 'the note to be recorded')
    }
    expect(await recent()).toEqual([a.id, c.id, b.id])
    await act(async () => root.unmount())
    document.body.replaceChildren()

    await render()
    await act(async () => void (await notesRepository.remove(c.id)))
    await waitFor(() => ws.notes?.length === 2, 'the deletion')
    await open()
    expect(section('Recentes')).toEqual(['Nota ARaiz', 'Nota BRaiz']) // name and place
    await act(async () => void (await notesRepository.restore(c.id)))
    await waitFor(() => section('Recentes').length === 3, 'the restored note')
    expect(section('Recentes')).toEqual(['Nota ARaiz', 'Nota CRaiz', 'Nota BRaiz'])
  })

  it('the history is only in the settings: no note changes and nothing is queued for Drive', async () => {
    const a = await notesRepository.create({ content: 'a' })
    const b = await notesRepository.create({ content: 'b' })
    const queue = await db.syncQueue.toArray()
    await render()
    for (const { id } of [a, b]) {
      await act(async () => ws.openNote(id))
      await waitFor(async () => (await recent())[0] === id, 'the note to be recorded')
    }
    expect(await db.syncQueue.toArray()).toEqual(queue)
    expect([await notesRepository.get(a.id), await notesRepository.get(b.id)]).toEqual([a, b])
  })
})

it('works offline, without any request', async () => {
  const fetch = vi.fn(() => Promise.reject(new Error('offline')))
  vi.stubGlobal('fetch', fetch)
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  const note = await notesRepository.create({ title: 'Compras', content: 'pão e leite' })
  await notesRepository.create({ title: 'Outra', content: '' })
  await render()
  await open()
  await type('leite')
  await waitFor(() => options().length === 1 && option('Compras'), 'the result')
  await act(async () => option('Compras').click())
  await waitFor(() => ws.activeNote?.id === note.id, 'the note to open')
  await run('nova anotação')
  await waitFor(() => ws.notes?.length === 3, 'the new note')
  expect(fetch).not.toHaveBeenCalled()
})

describe('actions of a note', () => {
  const shows = (text: string) => document.querySelector('[role=dialog]')?.textContent?.includes(text)
  const button = (name: string) => [...document.querySelectorAll<HTMLElement>('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)!
  const click = (el: HTMLElement) => act(async () => el.click())
  const recentCommands = async () => (await settingsRepository.load()).preferences.recentCommandIds
  const nameField = () => document.querySelector<HTMLInputElement>('[aria-label="Nome da anotação"]')
  async function typeName(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameField(), value)
      nameField()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const confirmName = () => act(async () => document.querySelector('form')!.requestSubmit())
  /** Finds the note, opens its actions with Tab and chooses one. */
  async function actOn(query: string, action: string) {
    await open()
    await type(query)
    await waitFor(() => options().length > 0, 'the results')
    await press('Tab')
    await waitFor(() => option('Renomear') && document.activeElement === field(), 'the actions')
    await type(action)
    await press('Enter')
  }
  async function setup() {
    const a = await notesRepository.create({ title: 'Aberta', content: 'texto' })
    const b = await notesRepository.create({ title: 'Sermão', content: '# Título\n\n- [ ] item' })
    await settingsRepository.recordOpenedNote(a.id)
    await render()
    return { a, b }
  }
  const get = async (id: string) => (await notesRepository.get(id))!

  it('Escape goes back one step at a time, to the search as it was', async () => {
    const { a } = await setup()
    textarea()!.focus()
    await open()
    await type('sermao')
    await press('Tab')
    await waitFor(() => option('Excluir'), 'the actions')
    expect(shows('Sermão')).toBe(true)
    await type('excluir')
    await press('Enter')
    await waitFor(() => shows('Excluir a anotação “Sermão”?'), 'the confirmation')
    await press('Escape')
    await waitFor(() => option('Excluir') && document.activeElement === field(), 'the actions again')
    await press('Escape')
    await waitFor(() => field()?.value === 'sermao' && document.activeElement === field(), 'the search again')
    await press('Escape')
    await closed()
    await waitFor(() => document.activeElement === textarea(), 'the editor to have the focus')
    expect(ws.activeNote?.id).toBe(a.id)
    expect(await recentCommands()).toEqual([])
  })

  it('with the mouse: the button of the row, and the right one', async () => {
    await setup()
    await open()
    await type('sermao')
    const actions = () => document.querySelector<HTMLElement>('[role=dialog] [aria-label="Ações de Sermão"]')
    await waitFor(actions, 'the button')
    await click(actions()!)
    await waitFor(() => option('Renomear'), 'the actions')
    await click(button('Voltar'))
    await waitFor(() => option('Sermão'), 'the search')
    await act(async () => void option('Sermão').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    await waitFor(() => option('Renomear'), 'the actions')
    await click(option('Abrir'))
    await waitFor(() => ws.activeNote?.title === 'Sermão', 'the note')
  })

  it('renames, refusing a name that is taken, and keeps the kind of file', async () => {
    const { b } = await setup()
    await actOn('sermao', 'renomear')
    await waitFor(() => document.activeElement === nameField(), 'the name')
    expect(nameField()!.value).toBe('Sermão')
    await typeName('aberta')
    await confirmName()
    await waitFor(() => document.querySelector('[role=alert]'), 'the error')
    expect((await get(b.id)).title).toBe('Sermão')
    await typeName('Sermão do monte')
    await confirmName()
    await closed()
    expect(await get(b.id)).toMatchObject({ title: 'Sermão do monte', format: b.format, content: b.content })
    await waitFor(() => document.body.textContent!.includes('renomeada para “Sermão do monte”'), 'the message')
    await waitFor(async () => (await recentCommands())[0] === 'note.rename', 'the record')
  })

  it('giving up on renaming changes nothing and is not recorded', async () => {
    const { b } = await setup()
    await actOn('sermao', 'renomear')
    await waitFor(() => nameField(), 'the name')
    await typeName('Outro')
    await click(button('Cancelar'))
    await waitFor(() => option('Renomear'), 'the actions')
    expect(await get(b.id)).toEqual(b)
    expect(await recentCommands()).toEqual([])
  })

  it('duplicates in the same folder, with another name each time, and opens the copy', async () => {
    const { b } = await setup()
    const parent = await folder('Estudos')
    await act(async () => void (await notesRepository.move(b.id, parent)))
    await waitFor(() => ws.folders.map.size === 1, 'the folder')
    await actOn('sermao', 'duplicar')
    await waitFor(() => ws.activeNote?.title === 'Sermão (cópia)', 'the copy')
    const copy = ws.activeNote!
    expect(copy).toMatchObject({ content: b.content, format: b.format, folderId: parent, driveFileId: null })
    expect(copy.id).not.toBe(b.id)
    await waitFor(() => document.querySelector(`nav [data-drag="note:${copy.id}"]`), 'the copy in the sidebar')
    await closed()
    await act(async () => void (await notesRepository.updateContent(copy.id, 'outro texto')))
    expect((await get(b.id)).content).toBe(b.content)
    await waitFor(async () => (await recent())[0] === copy.id && (await recentCommands())[0] === 'note.duplicate', 'the records')
    await open()
    await type('@sermao')
    await waitFor(() => options().length === 2, 'both')
    await act(async () => ws.setDialog(null))
    await act(async () => void (await ws.duplicateNote(b.id)))
    await waitFor(() => ws.activeNote?.title === 'Sermão (cópia) 2', 'the second copy')
  })

  it('moves to a folder found by name, and back to the root', async () => {
    const { b } = await setup()
    const parent = await folder('Estudos')
    const child = await folder('Bíblia', parent)
    await waitFor(() => ws.folders.map.size === 2, 'the folders')
    await actOn('sermao', 'mover')
    await waitFor(() => option('Raiz'), 'the places')
    expect(option('Raiz').getAttribute('aria-disabled')).toBe('true') // it is there already
    expect(options().map((o) => o.textContent)).toEqual([expect.stringContaining('Raiz'), 'Estudos', 'Bíblia'])
    await type('biblia')
    await waitFor(() => shows('Mover para: Estudos / Bíblia'), 'the destination')
    await press('Enter')
    await waitFor(async () => (await get(b.id)).folderId === child, 'the move')
    await closed()
    await actOn('sermao', 'mover')
    await waitFor(() => option('Raiz'), 'the places')
    await press('Enter') // the first possible one
    await waitFor(async () => (await get(b.id)).folderId === null, 'the way back')
    expect((await get(b.id)).content).toBe(b.content)
    await waitFor(async () => (await recentCommands()).join() === 'note.move', 'one record')
  })

  it('choosing where it already is does nothing, and giving up neither', async () => {
    const { b } = await setup()
    await actOn('sermao', 'mover')
    await waitFor(() => option('Raiz'), 'the places')
    await click(option('Raiz'))
    await press('Enter')
    expect(shows('Nenhum destino disponível.')).toBe(true)
    await press('Escape')
    await waitFor(() => option('Mover para'), 'the actions')
    expect(await get(b.id)).toEqual(b)
    expect(await recentCommands()).toEqual([])
  })

  it('deletes only after confirming; Enter by itself cancels; and it can be undone', async () => {
    const { b } = await setup()
    await actOn('sermao', 'excluir')
    await waitFor(() => shows('Excluir a anotação “Sermão”?'), 'the confirmation')
    expect(document.activeElement!.textContent).toBe('Cancelar')
    await click(document.activeElement as HTMLElement)
    await waitFor(() => option('Excluir'), 'the actions')
    expect((await get(b.id)).deletedAt).toBeNull()
    expect(await recentCommands()).toEqual([])

    await press('Enter') // "Abrir" is the first: nothing to do with deleting
    await closed()
    await actOn('sermao', 'excluir')
    await waitFor(() => button('Excluir'), 'the confirmation')
    await click(button('Excluir'))
    await waitFor(async () => (await get(b.id)).deletedAt !== null, 'the deletion')
    expect((await db.syncQueue.toArray()).find((q) => q.noteId === b.id)).toMatchObject({ operation: 'delete' })
    await waitFor(async () => (await recentCommands())[0] === 'note.delete', 'the record')
    await waitFor(() => button('Desfazer'), 'the way back')
    await click(button('Desfazer'))
    await waitFor(async () => (await get(b.id)).deletedAt === null, 'the note to be back')
  })

  it('by name, act on the open note, with what was just typed in it', async () => {
    const { a } = await setup()
    write(' novo')
    await run('>duplicar')
    await waitFor(() => ws.activeNote?.title === 'Aberta (cópia)', 'the copy')
    expect([ws.activeNote!.content, (await get(a.id)).content]).toEqual(['texto novo', 'texto novo'])
  })

  it('renaming and moving the open note while typing loses nothing', async () => {
    const { a } = await setup()
    const id = await folder('Estudos')
    await waitFor(() => ws.folders.map.size === 1, 'the folder')
    textarea()!.focus()
    write(' um')
    await run('mover para')
    await waitFor(() => option('Estudos'), 'the places')
    await press('Enter')
    await closed()
    await waitFor(() => document.activeElement === textarea(), 'the editor to have the focus')
    write(' dois')
    await run('renomear')
    await waitFor(() => nameField(), 'the name')
    await typeName('Outro nome')
    await confirmName()
    await closed()
    write(' três')
    await act(() => ws.saveNow())
    expect(await get(a.id)).toMatchObject({ title: 'Outro nome', folderId: id, content: 'texto um dois três' })
    expect(textarea()!.value).toBe('texto um dois três')
    expect(await db.noteRevisions.count()).toBe(0)
  })

  it('if the note is deleted elsewhere meanwhile, goes back to the search', async () => {
    const { b } = await setup()
    await actOn('sermao', 'renomear')
    await waitFor(() => nameField(), 'the name')
    await act(async () => void (await notesRepository.remove(b.id)))
    await waitFor(() => field()?.value === 'sermao', 'the search')
  })
})

describe('prefixes and recent commands', () => {
  it('shows what is being searched, until the prefix is erased', async () => {
    await notesRepository.create({ title: 'Tema do mês', content: '' })
    await render()
    const badge = () => document.querySelector('[role=dialog] [role=status]')?.textContent
    await open()
    expect(badge()).toBeUndefined()
    await type('>tema')
    await waitFor(() => badge() === 'Comandos' && options().length === 1, 'the commands')
    await type('@tema')
    await waitFor(() => badge() === 'Anotações' && option('Tema do mês') && options().length === 1, 'the notes')
    await type('tema')
    await waitFor(() => options().length === 2, 'everything')
    expect(badge()).toBeUndefined()
  })

  it('records a folder only if it was created, and lists what was done after the recent notes', async () => {
    await notesRepository.create({ title: 'A', content: '' })
    await render()
    const commands = async () => (await settingsRepository.load()).preferences.recentCommandIds
    const name = () => document.querySelector<HTMLInputElement>('[aria-label="Nome da pasta"]')
    await run('nova pasta')
    await waitFor(() => name(), 'the window')
    await press('Escape')
    await closed()
    await run('alternar tema')
    await waitFor(async () => (await commands()).length > 0, 'the record')
    expect(await commands()).toEqual(['theme.toggle'])
    await closed()
    await run('nova pasta')
    await waitFor(() => name(), 'the window')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name(), 'Estudos')
      name()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => document.querySelector('form')!.requestSubmit())
    await waitFor(async () => (await commands())[0] === 'folder.create', 'the record')
    await closed()
    await open()
    expect([...document.querySelectorAll('[role=group]')].map((g) => g.getAttribute('aria-label'))).toEqual(['Recentes', 'Comandos recentes', 'Ações'])
    expect(section('Comandos recentes').map((t) => t.split(/(?<=tema|pasta)/)[0])).toEqual(['Nova pasta', 'Alternar tema'])
  })

  it('what failed is not recorded', async () => {
    await render()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(notesRepository, 'create').mockRejectedValue(new Error('full'))
    await run('nova anot')
    await waitFor(() => document.body.textContent!.includes('Não foi possível criar a anotação.'), 'the message')
    expect((await settingsRepository.load()).preferences.recentCommandIds).toEqual([])
  })
})

describe('the previous note', () => {
  const altQ = (init: KeyboardEventInit = {}) => press('q', { altKey: true, ...init })
  const showing = (text: string) => waitFor(() => textarea()!.value === text, text)

  it('Alt+Q alternates, keeping what was just typed and the caret', async () => {
    const a = await notesRepository.create({ title: 'A', content: 'texto de A' })
    const b = await notesRepository.create({ title: 'B', content: 'texto de B' })
    await render()
    await act(async () => ws.openNote(a.id))
    await showing('texto de A')
    await act(async () => ws.openNote(b.id))
    await showing('texto de B')
    await act(async () => write(' e mais')) // not saved yet
    textarea()!.setSelectionRange(2, 5)
    textarea()!.focus()
    expect((await altQ()).defaultPrevented).toBe(true)
    await showing('texto de A')
    expect((await notesRepository.get(b.id))!.content).toBe('texto de B e mais')
    await altQ({ repeat: true }) // held down: nothing else happens
    await tick(50)
    expect(textarea()!.value).toBe('texto de A')
    await altQ()
    await showing('texto de B e mais')
    expect([textarea()!.selectionStart, textarea()!.selectionEnd]).toEqual([2, 5])
    // AltGr+Q is a character, and with a window open the shortcut is not heard.
    expect((await press('/', { altKey: true, ctrlKey: true, code: 'KeyQ' })).defaultPrevented).toBe(false)
    await open()
    await altQ()
    await tick(50)
    expect(ws.activeNote?.id).toBe(b.id)
  })

  it('the command says which note it is, and is only there when there is one', async () => {
    const a = await notesRepository.create({ title: 'Primeira' })
    const b = await notesRepository.create({ title: 'Segunda' })
    await render()
    await open()
    await type('> anterior')
    expect(options()).toEqual([])
    await press('Escape')
    await closed()
    await act(async () => ws.openNote(a.id))
    await act(async () => ws.openNote(b.id))
    await waitFor(() => ws.previousNote?.id === a.id, 'the history')
    await open()
    await type('> anterior')
    expect(options().map((o) => o.textContent)).toEqual([expect.stringMatching(/Voltar à anotação anterior.*Primeira/)])
    await press('Enter')
    await closed()
    await waitFor(() => ws.activeNote?.id === a.id, 'the previous note')
  })
})

describe('in a new tab', () => {
  it.each([false, true])('from the actions of a note (synchronized: %s): that note, and here nothing changes', async (synced) => {
    const other = await notesRepository.create({ title: 'Outra', content: 'x' })
    const current = await notesRepository.create({ title: 'Atual', content: 'texto' })
    if (synced) await db.notes.update(other.id, { driveFileId: 'remote', accountId: 'acc' })
    const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null)
    await render()
    await act(async () => ws.openNote(current.id))
    await waitFor(() => textarea()!.value === 'texto', 'the note')
    await act(async () => write(' pendente'))
    textarea()!.focus()
    await open()
    await type('@outra')
    await press('Tab')
    await waitFor(() => option('Abrir em nova aba'), 'the actions')
    await act(async () => {
      option('Abrir em nova aba').click()
      // Still inside the click: later, the browser would block it.
      expect(windowOpen).toHaveBeenCalledExactlyOnceWith(`/#note=${other.id}`, '_blank', 'noopener')
    })
    await closed()
    await waitFor(async () => (await notesRepository.get(current.id))!.content === 'texto pendente', 'the text to be saved')
    expect(ws.activeNote?.id).toBe(current.id)
    expect(textarea()!.value).toBe('texto pendente')
    expect(document.activeElement).toBe(textarea())
    expect(await db.notes.count()).toBe(2)
  })
})

it('shows the piece of the text where it was found, marked', async () => {
  await notesRepository.create({ title: 'Viagem', content: `${'Nada aqui. '.repeat(200)}\n\nReservar o **hotel** em [São Paulo](https://x.com)` })
  await render()
  await open()
  await type('hotel paulo')
  await waitFor(() => option('Viagem'), 'the note')
  const text = option('Viagem').querySelector('[data-snippet]')!
  expect(text.textContent).toMatch(/^…[^*[\]]*hotel em São Paulo$/)
  expect([...text.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['hotel', 'Paulo'])
})

describe('the path of each note', () => {
  const paths = () => options().map((o) => o.querySelector('[data-path]')?.textContent)
  const shows = (...expected: string[]) => waitFor(() => String(paths()) === String(expected), expected.join(' | '))

  it('tells notes with the same name apart, and follows every change while open', async () => {
    const work = await folder('Trabalho')
    const projects = await folder('Projetos', work)
    const home = await folder('Casa')
    const a = await notesRepository.create({ title: 'Plano', content: 'a', folderId: projects })
    await notesRepository.create({ title: 'Plano', content: 'b', folderId: home })
    await render()
    await open()
    await type('@plano')
    await waitFor(() => options().length === 2, 'the notes')
    expect(paths().sort()).toEqual(['Casa', 'Trabalho / Projetos'])
    await type('@plano proj')
    await shows('Trabalho / Projetos')
    await act(async () => void (await foldersRepository.rename(work, 'Emprego')))
    await shows('Emprego / Projetos')
    await act(async () => void (await foldersRepository.move(projects, home)))
    await shows('Casa / Projetos')
    await type('@plano a')
    await act(async () => void (await notesRepository.move(a.id, work)))
    await waitFor(() => paths().includes('Emprego') && !paths().includes('Casa / Projetos'), 'the new folder')
    await act(async () => void (await notesRepository.move(a.id, null)))
    await waitFor(() => paths().includes('Raiz'), 'the root')
  })

  it('goes with the piece of text, both marked', async () => {
    const inside = await folder('Viagens', await folder('Família'))
    await notesRepository.create({ title: 'Roteiro', content: 'Reservar o **hotel** cedo', folderId: inside })
    await render()
    await open()
    await type('viagens hotel')
    await waitFor(() => option('Roteiro'), 'the note')
    const row = option('Roteiro')
    const marks = (what: string) => [...row.querySelectorAll(`[${what}] mark`)].map((m) => m.textContent)
    expect(row.querySelector('[data-path]')!.textContent).toBe('Família / Viagens')
    expect(row.querySelector('[data-snippet]')!.textContent).toBe('Reservar o hotel cedo')
    expect([marks('data-path'), marks('data-snippet')]).toEqual([['Viagens'], ['hotel']])
  })

  it('typing reads nothing from the database', async () => {
    await notesRepository.create({ title: 'Plano', folderId: await folder('Casa') })
    await render()
    await open()
    await tick(100)
    const reads = (['get', 'getAll', 'openCursor'] as const).flatMap((m) => [vi.spyOn(IDBObjectStore.prototype, m), vi.spyOn(IDBIndex.prototype, m)])
    for (const query of ['p', 'pl', 'plano', 'plano casa']) await type(query)
    await shows('Casa')
    expect(reads.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBe(0)
  })
})
