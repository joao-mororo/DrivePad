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

// The real screen: the toolbar's "Tabela" menu on the visual editor, over the real repositories.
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
const bar = () => document.querySelector<HTMLElement>('section[aria-label=Editor] > header')!
const tools = () => [...bar().querySelectorAll('[role=toolbar] button')].map((b) => b.getAttribute('aria-label'))
const tool = (label: string) => bar().querySelector<HTMLButtonElement>(`[role=toolbar] [aria-label="${label}"]`)!
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role=menu] [role^=menuitem]')]
const item = (text: string) => menuItems().find((i) => i.textContent!.trim() === text)!
const openMenu = async (label: string) => {
  // Radix ignores a key on the trigger that comes while the last menu is still closing.
  await pause(50)
  await act(async () => void tool(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await waitFor(() => menuItems().length > 0, 'the menu')
}
const pick = async (text: string) => {
  await act(async () => item(text).click())
  await waitFor(() => menuItems().length === 0, 'the menu to close')
}
const caretAt = (text: string, offset = 0) => act(async () => void cm()!.dispatch({ selection: { anchor: cm()!.state.doc.toString().indexOf(text) + offset } }))
const doc = () => cm()!.state.doc.toString()
/** The source with the caret marked, as the user would see where typing goes. */
const marked = () => {
  const head = cm()!.state.selection.main.head
  return `${doc().slice(0, head)}‸${doc().slice(head)}`
}
const press = (key: string, mods: { ctrl?: boolean; shift?: boolean } = {}) =>
  act(async () => void runScopeHandlers(cm()!, new KeyboardEvent('keydown', { key, keyCode: key === 'Tab' ? 9 : key.toUpperCase().charCodeAt(0), ctrlKey: mods.ctrl, shiftKey: mods.shift, bubbles: true, cancelable: true }), 'editor'))

let width = 844
beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
  await settingsRepository.updatePreferences({ editorMode: 'visual' })
  width = 844
  // jsdom has no layout: only the bar is measured.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this === bar() ? width : 0
  })
})
afterEach(async () => {
  await act(() => ws.saveNow())
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

const NOTE = 'Compras\n\n| Item | Qtd |\n|:---|---:|\n| **Pão** | 2 |\n| [Leite](https://x.y) | 1 |\n\nfim'

async function open(content = NOTE) {
  const note = await notesRepository.create({ content })
  await render()
  await act(async () => ws.openNote(note.id))
  await setMode('visual')
  await waitFor(() => doc() === content, 'the note')
  await waitFor(() => tools().length > 0, 'the tools')
  return note
}

describe('the "Tabela" menu', () => {
  it('is there only while the caret is in a table, and follows it', async () => {
    await open()
    await caretAt('Compras')
    await waitFor(() => !tools().includes('Tabela'), 'no table menu outside')
    await caretAt('Qtd')
    await waitFor(() => tools().includes('Tabela'), 'the table menu')
    await caretAt('fim')
    await waitFor(() => !tools().includes('Tabela'), 'the menu to go')
  })

  it('offers the six operations; on the header, what would break the table is disabled', async () => {
    await open()
    await caretAt('Qtd')
    await waitFor(() => tools().includes('Tabela'), 'the table menu')
    await openMenu('Tabela')
    const labels = ['Inserir coluna à esquerda', 'Inserir coluna à direita', 'Excluir coluna', 'Inserir linha acima', 'Inserir linha abaixo', 'Excluir linha']
    expect(menuItems().map((i) => i.textContent!.trim())).toEqual(labels)
    const disabled = () => menuItems().filter((i) => i.hasAttribute('data-disabled')).map((i) => i.textContent!.trim())
    expect(disabled()).toEqual(['Inserir linha acima', 'Excluir linha'])
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await waitFor(() => menuItems().length === 0, 'the menu to close')
    await caretAt('Pão')
    await openMenu('Tabela')
    expect(disabled()).toEqual([])
  })

  it('a table of one column cannot lose it', async () => {
    await open('| Só |\n|---|\n| 1 |')
    await caretAt('1')
    await waitFor(() => tools().includes('Tabela'), 'the table menu')
    await openMenu('Tabela')
    expect(item('Excluir coluna').hasAttribute('data-disabled')).toBe(true)
    expect(item('Excluir linha').hasAttribute('data-disabled')).toBe(false)
  })

  it('on a narrow screen it is there too, next to "Mais formatação"', async () => {
    width = 320
    await open()
    await caretAt('Pão')
    await waitFor(() => tools().includes('Tabela'), 'the table menu')
    expect(tools()).toEqual(['Título', 'Negrito', 'Tabela', 'Mais formatação'])
  })
})

describe('operations from the menu', () => {
  it('a column: the Markdown, the caret, Ctrl+Z and Ctrl+Y, and the traditional mode and the saved note show the same text', async () => {
    const note = await open()
    await caretAt('Pão')
    await openMenu('Tabela')
    await pick('Inserir coluna à direita')
    const changed = 'Compras\n\n| Item |  | Qtd |\n|:---|---|---:|\n| **Pão** |  | 2 |\n| [Leite](https://x.y) |  | 1 |\n\nfim'
    expect(doc()).toBe(changed)
    expect(marked()).toContain('| **Pão** | ‸ | 2 |')
    expect(cm()!.hasFocus || document.activeElement === cm()!.contentDOM).toBe(true)
    await press('z', { ctrl: true })
    expect(doc()).toBe(NOTE)
    await press('y', { ctrl: true })
    expect(doc()).toBe(changed)
    await act(() => ws.saveNow())
    expect((await notesRepository.get(note.id))!.content).toBe(changed)
    await setMode('markdown')
    expect(textarea()!.value).toBe(changed)
    await setMode('visual')
    expect(doc()).toBe(changed)
  })

  it('typing goes into the new cell, Tab and Shift+Tab go through it, Tab at the end adds a full row', async () => {
    await open('| a | b |\n|---|---|\n| 1 | 2 |')
    await caretAt('a', 1)
    await openMenu('Tabela')
    await pick('Inserir coluna à esquerda')
    await act(async () => void cm()!.dispatch(cm()!.state.replaceSelection('x'), { userEvent: 'input.type' }))
    expect(doc()).toBe('| x | a | b |\n|---|---|---|\n|  | 1 | 2 |')
    await press('Tab')
    await press('Tab')
    await press('Tab', { shift: true })
    expect(marked()).toBe('| x | a‸ | b |\n|---|---|---|\n|  | 1 | 2 |')
    for (let i = 0; i < 5; i++) await press('Tab')
    expect(doc()).toBe('| x | a | b |\n|---|---|---|\n|  | 1 | 2 |\n|  |  |  |')
  })

  it('rows: added below and above, deleted; the caret where the user is working', async () => {
    await open()
    await caretAt('Pão')
    await openMenu('Tabela')
    await pick('Inserir linha abaixo')
    expect(marked()).toContain('| **Pão** | 2 |\n| ‸ |  |\n| [Leite]')
    await openMenu('Tabela')
    await pick('Inserir linha acima')
    expect(marked()).toContain('| **Pão** | 2 |\n| ‸ |  |\n|  |  |\n| [Leite]')
    await openMenu('Tabela')
    await pick('Excluir linha')
    await openMenu('Tabela')
    await pick('Excluir linha')
    expect(doc()).toBe(NOTE)
    await openMenu('Tabela')
    await pick('Excluir coluna')
    expect(doc()).toBe('Compras\n\n| Qtd |\n|---:|\n| 2 |\n| 1 |\n\nfim')
    // One Ctrl+Z per operation: the column, then each row, back to the two that were added.
    await press('z', { ctrl: true })
    expect(doc()).toBe(NOTE)
    await press('z', { ctrl: true })
    expect(doc()).toBe('Compras\n\n| Item | Qtd |\n|:---|---:|\n| **Pão** | 2 |\n|  |  |\n| [Leite](https://x.y) | 1 |\n\nfim')
    await press('z', { ctrl: true })
    expect(doc()).toBe('Compras\n\n| Item | Qtd |\n|:---|---:|\n| **Pão** | 2 |\n|  |  |\n|  |  |\n| [Leite](https://x.y) | 1 |\n\nfim')
  })
})
