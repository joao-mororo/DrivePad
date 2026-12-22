// @vitest-environment jsdom
import '@/test/dom'
import { redo, undo } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { db } from '@/database/db'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { EditorMode } from '@/types/settings'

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
const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')
const cm = () => {
  const el = document.querySelector<HTMLElement>('.cm-editor')
  return el && EditorView.findFromDOM(el)
}
const bar = () => document.querySelector('footer')?.textContent ?? ''
const words = () => [...document.querySelectorAll('footer span')].map((span) => span.textContent).find((text) => text?.includes('palavra'))
const shows = (expected: string) => waitFor(() => words() === expected, `"${expected}" (the bar says "${bar()}")`)
const setMode = async (editorMode: EditorMode) => {
  await act(() => settingsRepository.updatePreferences({ editorMode }))
  await waitFor(() => (editorMode === 'visual' ? cm() !== null : textarea() !== null), `${editorMode} mode`)
}
/** What the browser does for typing, and for its own undo and redo: a new value, then `input`. */
const setText = (text: string) =>
  act(async () => {
    textarea()!.value = text
    textarea()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
const type = (text: string) =>
  act(async () => void cm()!.dispatch({ changes: { from: cm()!.state.doc.length, insert: text }, userEvent: 'input.type' }))

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
})
afterEach(async () => {
  // Typing left unsaved would be saved after the test's window is gone.
  await act(() => ws.saveNow())
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe.each(['markdown', 'visual'] as const)('word count, %s mode', (mode) => {
  const typeIn = (all: string) => (mode === 'visual' ? type(all.slice(cm()!.state.doc.length)) : setText(all))

  beforeEach(() => settingsRepository.updatePreferences({ editorMode: mode }))

  it('an empty note: 0 palavras; one word: singular; then as it is typed', async () => {
    const note = await notesRepository.create({ content: '' })
    await render()
    await act(async () => ws.openNote(note.id))
    await setMode(mode)
    await shows('0 palavras')
    await typeIn('Olá')
    await shows('1 palavra')
    await typeIn('Olá, mundo!')
    await shows('2 palavras')
    await typeIn('Olá, mundo!\n\n# Não é **difícil**')
    await shows('5 palavras')
  })

  it('counts the Markdown text, not what the editor draws: no symbols, no link addresses', async () => {
    const note = await notesRepository.create({ content: '# Título\n\n- **um** item\n- [link](https://exemplo.com/a/b)\n\n😀 245' })
    await render()
    await act(async () => ws.openNote(note.id))
    await setMode(mode)
    await shows('5 palavras')
  })

  it('follows the note opened, and the one opened again', async () => {
    const a = await notesRepository.create({ content: 'uma duas três' })
    const b = await notesRepository.create({ content: 'só uma' })
    await render()
    await setMode(mode)
    await act(async () => ws.openNote(a.id))
    await shows('3 palavras')
    await act(async () => ws.openNote(b.id))
    await shows('2 palavras')
    await act(async () => ws.openNote(a.id))
    await shows('3 palavras')
  })

  it('counts unsaved typing, and a version that comes from elsewhere', async () => {
    const note = await notesRepository.create({ content: 'um' })
    await render()
    await act(async () => ws.openNote(note.id))
    await setMode(mode)
    await shows('1 palavra')
    await typeIn('um dois')
    await shows('2 palavras')
    expect((await notesRepository.get(note.id))!.content).toBe('um') // not saved yet
    await act(() => ws.saveNow())
    await act(async () => void (await notesRepository.updateContent(note.id, 'outro dispositivo escreveu isto')))
    await shows('4 palavras')
  })

  it('does not count again when only the caret moves', async () => {
    const note = await notesRepository.create({ content: 'um dois três' })
    await render()
    await act(async () => ws.openNote(note.id))
    await setMode(mode)
    await shows('3 palavras')
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment')
    if (mode === 'visual') await act(async () => void cm()!.dispatch({ selection: { anchor: 2 } }))
    else await act(async () => void textarea()!.setSelectionRange(2, 2))
    await act(async () => void document.dispatchEvent(new Event('selectionchange')))
    await pause(50)
    expect(segment).not.toHaveBeenCalled()
    segment.mockRestore()
  })
})

describe('undo and redo', () => {
  it('visual mode', async () => {
    const note = await notesRepository.create({ content: 'um' })
    await render()
    await act(async () => ws.openNote(note.id))
    await setMode('visual')
    await shows('1 palavra')
    await type(' dois três')
    await shows('3 palavras')
    await act(async () => void undo(cm()!))
    await shows('1 palavra')
    await act(async () => void redo(cm()!))
    await shows('3 palavras')
  })

  it('traditional mode: the browser undoes and redoes, and says so with `input`', async () => {
    const note = await notesRepository.create({ content: 'um' })
    await render()
    await act(async () => ws.openNote(note.id))
    await setMode('markdown')
    await setText('um dois três')
    await shows('3 palavras')
    await setText('um')
    await shows('1 palavra')
    await setText('um dois três')
    await shows('3 palavras')
  })
})

describe('a large note', () => {
  it('about 400 KB: each change counts again only the part that changed, not the whole text', { timeout: 20_000 }, async () => {
    const content = 'Lorem ipsum dolor sit amet, **consectetur** adipiscing elit. Não é difícil.\n'.repeat(5_000)
    const note = await notesRepository.create({ content })
    await render()
    await act(async () => ws.openNote(note.id))
    await setMode('visual')
    await shows('55.000 palavras')
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment')
    for (let i = 1; i <= 10; i++) {
      await type(` mais${i}`)
      await shows(`${(55_000 + i).toLocaleString('pt-BR')} palavras`)
    }
    // One piece (the last line) per change; the time it takes is measured in wordCount.test.ts.
    expect(segment).toHaveBeenCalledTimes(10)
    for (const [text] of segment.mock.calls) expect(text.length).toBeLessThan(1000)
    segment.mockRestore()
  })
})
