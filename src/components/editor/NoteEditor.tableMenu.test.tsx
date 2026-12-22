// @vitest-environment jsdom
import '@/test/dom'
import { EditorView, runScopeHandlers } from '@codemirror/view'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { db } from '@/database/db'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { EditorMode } from '@/types/settings'

// The real screen: a right click on a table of the visual editor, over the real repositories.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}
const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
async function waitFor(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await pause(10)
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
const cm = () => {
  const el = document.querySelector<HTMLElement>('.cm-editor')
  return el && EditorView.findFromDOM(el)
}
const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')
const setMode = async (editorMode: EditorMode) => {
  await act(() => settingsRepository.updatePreferences({ editorMode }))
  await waitFor(() => (editorMode === 'visual' ? cm() !== null : textarea() !== null), `${editorMode} mode`)
}
const doc = () => cm()!.state.doc.toString()
const bar = () => document.querySelector<HTMLElement>('section[aria-label=Editor] > header')!
const tools = () => [...bar().querySelectorAll('[role=toolbar] button')].map((b) => b.getAttribute('aria-label'))
const tool = (label: string) => bar().querySelector<HTMLButtonElement>(`[role=toolbar] [aria-label="${label}"]`)!
const menu = () => document.querySelector<HTMLElement>('[role=menu]')
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role=menu] [role^=menuitem]')]
const labels = () => menuItems().map((i) => i.textContent!.trim())
const disabled = () => menuItems().filter((i) => i.hasAttribute('data-disabled')).map((i) => i.textContent!.trim())
const closed = () => waitFor(() => menu() === null, 'the menu to close')
const pick = async (text: string) => {
  await act(async () => menuItems().find((i) => i.textContent!.trim() === text)!.click())
  await closed()
}
const press = (key: string, mods: { ctrl?: boolean } = {}) =>
  act(async () => void runScopeHandlers(cm()!, new KeyboardEvent('keydown', { key, keyCode: key.toUpperCase().charCodeAt(0), ctrlKey: mods.ctrl, bubbles: true, cancelable: true }), 'editor'))
/** The cell drawn with this text. */
const cell = (text: string) => [...document.querySelectorAll<HTMLElement>('.md-cell')].find((c) => c.textContent!.trim() === text)!
/** A right click, as the browser sends it. Returns whether the browser's own menu was prevented. */
async function rightClick(target: Element, x = 100, y = 100) {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 })
  await act(async () => void target.dispatchEvent(event))
  return event.defaultPrevented
}
const openOn = async (text: string, x = 100, y = 100) => {
  expect(await rightClick(cell(text), x, y)).toBe(true)
  await waitFor(() => menuItems().length > 0, 'the menu')
}
const LABELS = ['Inserir coluna à esquerda', 'Inserir coluna à direita', 'Excluir coluna', 'Inserir linha acima', 'Inserir linha abaixo', 'Excluir linha']

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
  await settingsRepository.updatePreferences({ editorMode: 'visual' })
})
afterEach(async () => {
  await act(() => ws.saveNow())
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

const NOTE = 'Compras\n\n| Item | Qtd |\n|:---|---:|\n| **Pão** | 2 |\n\nOutra:\n\n| Só |\n|---|\n| x |'

async function open(content = NOTE) {
  const note = await notesRepository.create({ content })
  await render()
  await act(async () => ws.openNote(note.id))
  await setMode('visual')
  await waitFor(() => doc() === content && document.querySelector('.md-cell') !== null, 'the note')
  return note
}

describe('right click on a table', () => {
  it('opens the menu at the pointer instead of the browser\'s, for the cell under it', async () => {
    await open()
    await openOn('Qtd', 120, 80)
    expect(labels()).toEqual(LABELS)
    // The caret went to the cell clicked: the header, where these would break the table.
    expect(doc().slice(0, cm()!.state.selection.main.head).endsWith('| Item | ')).toBe(true)
    expect(disabled()).toEqual(['Inserir linha acima', 'Excluir linha'])
    const anchor = document.querySelector<HTMLElement>('[data-table-menu-anchor]')!
    expect([anchor.style.left, anchor.style.top]).toEqual(['120px', '80px'])
  })

  it('knows which table it is on when a note has several', async () => {
    await open()
    await openOn('x')
    expect(disabled()).toEqual(['Excluir coluna']) // that table has one column
    await pick('Inserir coluna à direita')
    expect(doc()).toBe('Compras\n\n| Item | Qtd |\n|:---|---:|\n| **Pão** | 2 |\n\nOutra:\n\n| Só |  |\n|---|---|\n| x |  |')
    await openOn('Pão')
    expect(disabled()).toEqual([])
  })

  it.each([
    ['Inserir coluna à esquerda', '|  | Item | Qtd |\n|---|:---|---:|\n|  | **Pão** | 2 |'],
    ['Inserir coluna à direita', '| Item |  | Qtd |\n|:---|---|---:|\n| **Pão** |  | 2 |'],
    ['Excluir coluna', '| Qtd |\n|---:|\n| 2 |'],
    ['Inserir linha acima', '| Item | Qtd |\n|:---|---:|\n|  |  |\n| **Pão** | 2 |'],
    ['Inserir linha abaixo', '| Item | Qtd |\n|:---|---:|\n| **Pão** | 2 |\n|  |  |'],
    ['Excluir linha', '| Item | Qtd |\n|:---|---:|'],
  ])('%s: only that table changes, and Ctrl+Z and Ctrl+Y undo and redo it', async (label, table) => {
    const note = await open()
    await openOn('Pão')
    await pick(label)
    const changed = NOTE.replace('| Item | Qtd |\n|:---|---:|\n| **Pão** | 2 |', table)
    expect(doc()).toBe(changed)
    await press('z', { ctrl: true })
    expect(doc()).toBe(NOTE)
    await press('y', { ctrl: true })
    expect(doc()).toBe(changed)
    await act(() => ws.saveNow())
    expect((await notesRepository.get(note.id))!.content).toBe(changed)
  })

  it('a selection clicked inside stays selected', async () => {
    await open()
    const from = doc().indexOf('Pão')
    await act(async () => void cm()!.dispatch({ selection: { anchor: from, head: from + 3 } }))
    vi.spyOn(EditorView.prototype, 'posAtCoords').mockReturnValue(from + 1)
    await openOn('Pão')
    expect(cm()!.state.selection.main).toMatchObject({ from, to: from + 3 })
  })
})

describe('closing', () => {
  it('Escape closes it, and the caret is back in the text', async () => {
    await open()
    await openOn('Pão')
    await act(async () => void menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    await closed()
    expect(doc()).toBe(NOTE)
    await waitFor(() => document.activeElement === cm()!.contentDOM, 'the focus back in the text')
  })

  it('a click outside closes it, and changes nothing', async () => {
    await open()
    await openOn('Pão')
    await pause(20) // the menu listens for clicks outside once it is open
    await act(async () => void document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })))
    await closed()
    expect(doc()).toBe(NOTE)
  })

  it('opening another note, or leaving the visual mode, closes it', async () => {
    const first = await open()
    const other = await notesRepository.create({ content: '| a |\n|---|' })
    await openOn('Pão')
    await act(async () => ws.openNote(other.id))
    await closed()
    await act(async () => ws.openNote(first.id))
    await waitFor(() => doc() === NOTE, 'the first note again')
    await openOn('Pão')
    await setMode('markdown')
    await closed()
  })
})

describe('elsewhere, nothing changes', () => {
  it('outside a table, the browser\'s own menu', async () => {
    await open()
    const paragraph = [...document.querySelectorAll('.cm-line')].find((l) => l.textContent === 'Compras')!
    expect(await rightClick(paragraph)).toBe(false)
    await pause(30)
    expect(menu()).toBeNull()
  })

  it('a long press of a finger is left to the browser (selecting text)', async () => {
    await open()
    await act(async () => void cell('Pão').dispatchEvent(Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerType: 'touch' })))
    expect(await rightClick(cell('Pão'))).toBe(false)
    await pause(30)
    expect(menu()).toBeNull()
  })

  it('the traditional mode keeps the browser\'s menu, tables included', async () => {
    await settingsRepository.updatePreferences({ editorMode: 'markdown' })
    const note = await notesRepository.create({ content: NOTE })
    await render()
    await act(async () => ws.openNote(note.id))
    await waitFor(() => textarea()?.value === NOTE, 'the note')
    expect(await rightClick(textarea()!)).toBe(false)
    await pause(30)
    expect(menu()).toBeNull()
  })

  it('the toolbar\'s "Tabela" menu still works, after the right-click one', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this === bar() ? 844 : 0
    })
    await open()
    await openOn('Pão')
    await pick('Inserir linha abaixo')
    await waitFor(() => tools().includes('Tabela'), 'the toolbar menu')
    await pause(50)
    await act(async () => void tool('Tabela').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    await waitFor(() => menuItems().length > 0, 'the toolbar menu to open')
    expect(labels()).toEqual(LABELS)
    await pick('Excluir linha')
    expect(doc()).toBe(NOTE)
  })
})

describe('near the edges of the window', () => {
  /** jsdom has no layout: a window of 1024 × 768, and a menu of 220 × 200 (what is measured is the box around it). */
  function layout() {
    const isMenu = (el: Element) => el.getAttribute('role') === 'menu' || el.hasAttribute('data-radix-popper-content-wrapper')
    for (const [name, value] of [['clientWidth', 1024], ['clientHeight', 768]] as const) {
      vi.spyOn(document.documentElement, name, 'get').mockReturnValue(value)
    }
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return isMenu(this) ? 220 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return isMenu(this) ? 200 : 0
    })
    const rect = Element.prototype.getBoundingClientRect
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this instanceof HTMLElement && this.dataset.tableMenuAnchor !== undefined) return new DOMRect(parseFloat(this.style.left), parseFloat(this.style.top), 0, 0)
      if (isMenu(this)) return new DOMRect(0, 0, 220, 200)
      return rect.call(this)
    })
  }
  /** Where the menu was put: its top left corner. */
  async function placed() {
    const wrapper = () => document.querySelector<HTMLElement>('[data-radix-popper-content-wrapper]')
    await waitFor(() => /translate\(/.test(wrapper()?.style.transform ?? ''), 'the menu to be placed')
    const [, x, y] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(wrapper()!.style.transform)!
    return { x: Number(x), y: Number(y) }
  }

  it('in the middle: to the right of the pointer, going down from it', async () => {
    layout()
    await open()
    await openOn('Pão', 300, 200)
    expect(await placed()).toEqual({ x: 302, y: 200 })
  })

  it('in the bottom right corner: moved up and left, all of it inside the window', async () => {
    layout()
    await open()
    await openOn('Pão', 1010, 760)
    const { x, y } = await placed()
    expect(x + 220).toBeLessThanOrEqual(1010) // to the left of the pointer
    expect(y + 200).toBeLessThanOrEqual(768 - 8)
    expect(x).toBeGreaterThanOrEqual(8)
    expect(y).toBeGreaterThanOrEqual(8)
  })
})
