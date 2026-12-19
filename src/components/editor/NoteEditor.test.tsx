// @vitest-environment jsdom
import '@/test/dom'
import { EditorView } from '@codemirror/view'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { db } from '@/database/db'
import { notesRepository } from '@/services/storage/notesRepository'
import { createSyncStore } from '@/services/sync/syncStore'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { EditorMode } from '@/types/settings'

// The real screen over the real repositories: only layout is missing in jsdom.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

async function waitFor(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))
  }
  throw new Error(`timed out waiting for ${what}`)
}
async function render() {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root.render(
      <WorkspaceProvider>
        <NoteEditor />
        <Probe />
      </WorkspaceProvider>,
    ),
  )
  await waitFor(() => ws.ready && ws.activeNote !== undefined, 'the workspace')
}
const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')
const cm = () => {
  const el = document.querySelector<HTMLElement>('.cm-editor')
  return el && EditorView.findFromDOM(el)
}
const setMode = async (editorMode: EditorMode) => {
  await act(() => settingsRepository.updatePreferences({ editorMode }))
  await waitFor(() => (editorMode === 'visual' ? cm() !== null : textarea() !== null), `${editorMode} mode`)
}
function typeInTextarea(text: string, at = textarea()!.value.length) {
  const el = textarea()!
  el.setRangeText(text, at, at, 'end')
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
const stored = async (id: string) => (await notesRepository.get(id))!

describe('which mode opens', () => {
  it('a new user starts in the visual mode, and opening writes nothing to the note', async () => {
    const note = await notesRepository.create({ content: '# Oi' })
    const queue = await db.syncQueue.toArray()
    await render()
    await waitFor(() => cm()?.state.doc.toString() === '# Oi', 'the visual editor')
    await act(() => ws.saveNow())
    expect(await stored(note.id)).toEqual(note)
    expect(await db.syncQueue.toArray()).toEqual(queue)
  })

  it('whoever chose the traditional mode never sees the other one, on any start', async () => {
    await settingsRepository.updatePreferences({ editorMode: 'markdown' })
    await notesRepository.create({ content: '# Oi' })
    // The editor and the workspace read the preference separately: here the editor (which asks first) gets it last.
    let late = true
    const load = settingsRepository.load
    vi.spyOn(settingsRepository, 'load').mockImplementation(() => {
      if (!late) return load()
      late = false
      return new Dexie.Promise((resolve) => setTimeout(resolve, 150)).then(load) as never
    })
    let seen = false
    const observer = new MutationObserver(() => (seen ||= cm() !== null))
    observer.observe(document.body, { childList: true, subtree: true })
    for (let start = 0; start < 2; start++) {
      if (start) await act(async () => root.unmount())
      late = true
      await render()
      await waitFor(() => textarea()?.value === '# Oi', 'the note')
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 300)))
      expect(cm()).toBeNull()
      expect(textarea()!.className).not.toContain('opacity-0')
    }
    observer.disconnect()
    vi.restoreAllMocks()
    expect(seen).toBe(false)
  })
})

describe('traditional mode', () => {
  beforeEach(() => settingsRepository.updatePreferences({ editorMode: 'markdown' }))

  it('shows the source and saves it as typed', async () => {
    const note = await notesRepository.create({ content: '# Oi' })
    await render()
    expect(cm()).toBeNull()
    expect(textarea()!.value).toBe('# Oi')
    await act(async () => typeInTextarea('\n**b**'))
    await act(() => ws.saveNow())
    expect(await stored(note.id)).toMatchObject({ content: '# Oi\n**b**', localVersion: 2, syncStatus: 'pending' })
  })

  it('Enter in a list continues it in .md notes, and is a normal Enter in .txt ones', async () => {
    const md = await notesRepository.create({ content: '- a' })
    await render()
    const press = () => {
      const el = textarea()!
      el.setSelectionRange(3, 3)
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      el.dispatchEvent(event)
      return event.defaultPrevented
    }
    await act(async () => expect(press()).toBe(true))
    expect(textarea()!.value).toBe('- a\n- ')
    await act(() => ws.saveNow())
    expect((await stored(md.id)).content).toBe('- a\n- ')

    const txt = await notesRepository.create({ content: '- a', format: 'text' })
    await act(async () => ws.openNote(txt.id))
    await waitFor(() => ws.activeNote?.id === txt.id, 'the .txt note')
    expect(press()).toBe(false)
  })
})

describe('switching modes', () => {
  beforeEach(() => settingsRepository.updatePreferences({ editorMode: 'markdown' }))

  it('during an edit loses nothing: text, caret and the pending save', async () => {
    const note = await notesRepository.create({ content: '# Título\n\num **dois** três' })
    await render()
    await act(async () => {
      typeInTextarea(' quatro') // not saved yet
      textarea()!.setSelectionRange(17, 17)
    })
    await setMode('visual')
    expect(cm()!.state.doc.toString()).toBe('# Título\n\num **dois** três quatro')
    expect(cm()!.state.selection.main.head).toBe(17)

    await act(async () => cm()!.dispatch({ changes: { from: 17, insert: 'X' }, userEvent: 'input.type' }))
    await setMode('markdown')
    expect(textarea()!.value).toBe('# Título\n\num **doXis** três quatro')
    await act(() => ws.saveNow())
    expect((await stored(note.id)).content).toBe('# Título\n\num **doXis** três quatro')
  })

  it('back and forth without editing writes nothing at all', async () => {
    const content = '* a\r\n+ b\r\n\r\n\r\n_i_  \r\n| a|b |\r\n|-|-|\r\n\r\nT\r\n==='
    const note = await notesRepository.create({ content })
    const before = await stored(note.id)
    await render()
    for (const mode of ['visual', 'markdown', 'visual', 'markdown'] as const) await setMode(mode)
    await act(() => ws.saveNow())
    expect(await stored(note.id)).toEqual(before)
  })

  it('keeps Windows line breaks when one line is edited', async () => {
    const note = await notesRepository.create({ content: 'a\r\nb\r\n' })
    await render()
    await setMode('visual')
    await act(async () => cm()!.dispatch({ changes: { from: 1, insert: 'X' }, userEvent: 'input.type' }))
    await act(() => ws.saveNow())
    expect((await stored(note.id)).content).toBe('aX\r\nb\r\n')
  })
})

describe('visual mode', () => {
  beforeEach(() => settingsRepository.updatePreferences({ editorMode: 'visual' }))

  it('old notes always open as the plain text they are', async () => {
    const legacy = await notesRepository.create({ content: '* [ ] # não é Markdown', format: 'text' })
    // As stored by earlier versions: no format at all.
    await db.notes.where('id').equals(legacy.id).modify((n) => void delete n.format)
    const md = await notesRepository.create({ content: '# é' })
    await render()
    await act(async () => ws.openNote(legacy.id))
    await waitFor(() => textarea()?.value === '* [ ] # não é Markdown', 'the plain editor')
    expect(cm()).toBeNull()
    await act(async () => ws.openNote(md.id))
    await waitFor(() => cm()?.state.doc.toString() === '# é', 'the visual editor')
    await act(async () => ws.openNote(legacy.id))
    await waitFor(() => textarea()?.value === '* [ ] # não é Markdown', 'the plain editor again')
    expect(await stored(legacy.id)).not.toHaveProperty('format')
    expect((await stored(legacy.id)).localVersion).toBe(1)
  })

  it('a .md note recorded as plain text opens formatted once recognized, even while being edited', async () => {
    const note = await notesRepository.create({ title: 'Plano.md', content: '# Plano', format: 'text', accountId: 'a' })
    await db.notes.update(note.id, { remoteName: 'Plano.md', syncedTitle: 'Plano.md', driveFileId: 'file1' })
    await render()
    await waitFor(() => textarea()?.value === '# Plano', 'the plain editor')
    await act(async () => typeInTextarea(' novo')) // not saved yet
    await act(async () => void (await createSyncStore(db).recognizeMarkdown('a')))
    await waitFor(() => cm()?.state.doc.toString() === '# Plano novo', 'the visual editor')
    expect(document.querySelector('.md-h1')!.textContent).toBe('Plano novo')
    await act(() => ws.saveNow())
    expect(await stored(note.id)).toMatchObject({ title: 'Plano', format: 'markdown', content: '# Plano novo', localVersion: 2 })
    await setMode('markdown')
    expect(textarea()!.value).toBe('# Plano novo')
    expect(await db.noteRevisions.count()).toBe(0)
  })

  it('typing into the empty editor creates one .md note; the checkbox is saved and queued', async () => {
    await render()
    await waitFor(() => cm() !== null, 'the visual editor')
    await act(async () => cm()!.dispatch({ changes: { from: 0, insert: '- [ ] Estudar React' }, userEvent: 'input.paste' }))
    await waitFor(async () => (await db.notes.count()) === 1, 'the note')
    await waitFor(() => !!ws.activeNote, 'the active note')
    await act(async () => document.querySelector<HTMLInputElement>('.md-task input')!.click())
    await act(() => ws.saveNow())
    const [note] = await db.notes.toArray()
    expect(note).toMatchObject({ content: '- [x] Estudar React', format: 'markdown', syncStatus: 'pending' })
    expect(await db.syncQueue.where('noteId').equals(note.id).count()).toBe(1)
  })

  it('shows a version that arrives from sync, and reopens what was saved', async () => {
    const note = await notesRepository.create({ content: 'um' })
    await render()
    await waitFor(() => cm()?.state.doc.toString() === 'um', 'the note')
    await act(async () => void (await notesRepository.updateContent(note.id, '# um dois')))
    await waitFor(() => cm()!.state.doc.toString() === '# um dois', 'the new version')
    expect(document.querySelector('.md-h1')!.textContent).toBe('um dois')

    await act(async () => root.unmount())
    await render()
    await waitFor(() => cm()?.state.doc.toString() === '# um dois', 'the note after reloading')
    expect(await db.noteRevisions.count()).toBe(0)
  })

  it('typing wins over a version that arrives meanwhile, which is kept as a copy', async () => {
    const note = await notesRepository.create({ content: 'base' })
    await render()
    await waitFor(() => cm()?.state.doc.toString() === 'base', 'the note')
    await act(async () => {
      cm()!.dispatch({ changes: { from: 4, insert: ' aqui' }, userEvent: 'input.type' })
      await notesRepository.updateContent(note.id, 'base de outro lugar')
    })
    await act(() => ws.saveNow())
    expect((await stored(note.id)).content).toBe('base aqui')
    expect(await db.noteRevisions.toArray()).toMatchObject([{ content: 'base de outro lugar', format: 'markdown' }])
  })
})

describe('title and tools in one bar', () => {
  const bar = () => document.querySelector<HTMLElement>('section[aria-label=Editor] > header')!
  const tools = () => [...bar().querySelectorAll('[role=toolbar] button')].map((b) => b.getAttribute('aria-label'))
  const tool = (label: string) => bar().querySelector<HTMLButtonElement>(`[role=toolbar] [aria-label="${label}"]`)!
  const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role=menu] [role^=menuitem]')]
  const openMenu = async (label: string) => {
    await act(async () => void tool(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    await waitFor(() => menuItems().length > 0, 'the menu')
  }
  const pick = async (text: string) => {
    await act(async () => menuItems().find((i) => i.textContent!.trim().startsWith(text))!.click())
    await waitFor(() => menuItems().length === 0, 'the menu to close')
  }
  let width = 0
  beforeEach(() => {
    // jsdom has no layout. Only the bar is measured: the window is as wide as ever.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this === bar() ? width : 0
    })
  })
  afterEach(() => void vi.restoreAllMocks())

  it.each([
    [844, ['Título', 'Negrito', 'Itálico', 'Tachado', 'Código', 'Lista', 'Lista numerada', 'Checklist', 'Citação', 'Link', 'Inserir'], null],
    [512, ['Título', 'Negrito', 'Itálico', 'Lista', 'Checklist', 'Link', 'Mais formatação'], ['Tachado', 'Código', 'Lista numerada', 'Citação']],
    [390, ['Título', 'Negrito', 'Itálico', 'Checklist', 'Mais formatação'], ['Tachado', 'Código', 'Lista', 'Lista numerada', 'Citação', 'Link']],
    [320, ['Título', 'Negrito', 'Mais formatação'], ['Itálico', 'Tachado', 'Código', 'Lista', 'Lista numerada', 'Checklist', 'Citação', 'Link']],
  ])('%i px: what does not fit is in "Mais formatação"', async (w, visible, hidden) => {
    width = w
    await notesRepository.create({ content: 'um' })
    await render()
    await waitFor(() => tools().length > 0, 'the tools')
    expect(tools()).toEqual(visible)
    if (!hidden) return
    await openMenu('Mais formatação')
    expect(menuItems().map((i) => i.textContent!.trim().replace(/Ctrl.*/, '').trim())).toEqual([...hidden, 'Imagem…', 'Tabela', 'Bloco de código', 'Separador'])
  })

  it('the tools in the menu work, show their state, and Link opens its dialog', async () => {
    width = 320
    await notesRepository.create({ content: 'um' })
    await render()
    await waitFor(() => tools().length > 0, 'the tools')
    await act(async () => cm()!.dispatch({ selection: { anchor: 0, head: 2 } }))
    await openMenu('Mais formatação')
    await pick('Itálico')
    expect(cm()!.state.doc.toString()).toMatch(/^([*_])um\1$/)
    expect(tool('Mais formatação').className).toContain('text-primary')
    await openMenu('Mais formatação')
    expect(menuItems()[0].getAttribute('aria-checked')).toBe('true')
    await pick('Link')
    await waitFor(() => document.querySelector('[role=dialog]') !== null, 'the link dialog')
    expect(document.querySelector('[role=dialog]')!.textContent).toContain('Adicionar link')
  })

  it('every mode has the same bar, with tools only where there is formatting, always after the title', async () => {
    width = 844
    const title = 'Um título bem longo '.repeat(5).trim()
    const md = await notesRepository.create({ title, content: 'um' })
    const txt = await notesRepository.create({ title: 'compras', content: 'dois', format: 'text' })
    await render()
    await act(async () => ws.openNote(txt.id))
    await waitFor(() => textarea()?.value === 'dois', 'the plain editor')
    const first = bar()
    const look = first.className
    expect(tools()).toEqual([])
    await act(async () => ws.openNote(md.id))
    await waitFor(() => tools().length > 0, 'the tools')
    const name = bar().querySelector<HTMLElement>(':scope > button')!
    expect(name.title).toBe(`${title}\nRenomear (F2)`)
    expect(name.className).toContain('truncate')
    expect(name.compareDocumentPosition(tool('Título')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await setMode('markdown')
    expect(tools()).toEqual([])
    expect([bar(), bar().className]).toEqual([first, look])
    expect(look).toContain('h-9')
    expect(look).toContain('pointer-coarse:h-10')
    await act(async () => bar().querySelector<HTMLElement>(':scope > button')!.click())
    expect(ws.dialog).toEqual({ type: 'rename', noteId: md.id })
    // Said once, in the top bar.
    expect(document.querySelector('section[aria-label=Editor]')!.textContent).not.toContain('Editado')
  })
})
