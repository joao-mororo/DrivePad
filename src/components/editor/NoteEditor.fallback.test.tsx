// @vitest-environment jsdom
import '@/test/dom'
import { EditorView } from '@codemirror/view'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { db } from '@/database/db'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { assetRef, fakeAssets } from '@/test/assets'
import type { EditorMode } from '@/types/settings'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
/** The file of the visual editor: how many times it was asked for, and what comes of it. */
let requests: number
let arrive: () => void
let fail: () => void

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
  await waitFor(() => requests === 1, 'the request for the visual editor')
}
const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')
const hidden = () => textarea()!.className.split(' ').includes('opacity-0')
const cm = () => {
  const el = document.querySelector<HTMLElement>('.cm-editor')
  return el && EditorView.findFromDOM(el)
}
const thumbs = () => [...document.querySelectorAll('[aria-label="Imagens da anotação"] button')].map((b) => b.textContent)
const type = (text: string) =>
  act(async () => {
    const el = textarea()!
    el.setRangeText(text, el.value.length, el.value.length, 'end')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
const setMode = async (editorMode: EditorMode) => {
  await act(() => settingsRepository.updatePreferences({ editorMode }))
  await pause(30)
}
const failToLoad = async () => {
  await act(async () => fail())
  await waitFor(() => !hidden(), 'the source to show')
}

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
  await settingsRepository.updatePreferences({ editorMode: 'visual' })
  requests = 0
  const file = new Promise<void>((resolve, reject) => {
    arrive = resolve
    fail = () => reject(new TypeError('Failed to fetch dynamically imported module'))
  })
  file.catch(() => {})
  vi.doMock('@/components/editor/VisualEditor', async (original) => {
    requests++
    await file
    return original()
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(toast, 'warning')
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.doUnmock('@/components/editor/VisualEditor')
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('while the visual editor loads, and when it does', () => {
  it('the source is never seen, and what was typed meanwhile goes along', async () => {
    const note = await notesRepository.create({ content: `# Oi\n\n${assetRef(1)}` })
    await render()
    await pause(50)
    expect(hidden()).toBe(true)
    expect(thumbs()).toEqual([])
    await type(' fim')
    expect(hidden()).toBe(true)

    await act(async () => arrive())
    await waitFor(() => cm() !== null, 'the visual editor')
    expect(textarea()).toBeNull()
    expect(document.querySelector('.md-h1')!.textContent).toBe('Oi')
    await act(() => ws.saveNow())
    expect((await notesRepository.get(note.id))!.content).toBe(`# Oi\n\n${assetRef(1)} fim`)
    expect(toast.warning).not.toHaveBeenCalled()
  })
})

describe('when the visual editor cannot be loaded', () => {
  it('the source shows by itself, once and for all, with one notice', async () => {
    await notesRepository.create({ content: '# Oi' })
    await render()
    expect(hidden()).toBe(true)
    await failToLoad()
    expect(textarea()!.value).toBe('# Oi')
    expect(textarea()!.readOnly).toBe(false)
    await pause(100)
    expect(hidden()).toBe(false)
    expect(requests).toBe(1)
    expect(toast.warning).toHaveBeenCalledOnce()
    // The choice of the user stays for the next time.
    expect((await settingsRepository.load()).preferences.editorMode).toBe('visual')
  })

  it('typing before and after is kept and saved', async () => {
    const note = await notesRepository.create({ content: 'um' })
    await render()
    await type(' dois')
    const before = textarea()
    await failToLoad()
    expect(textarea()).toBe(before) // the same one: caret and undo are still there
    await type(' três')
    await act(() => ws.saveNow())
    expect(await notesRepository.get(note.id)).toMatchObject({ content: 'um dois três', syncStatus: 'pending' })
    expect(await db.notes.count()).toBe(1)
    expect(await db.noteRevisions.count()).toBe(0)
  })

  it('other notes show too', async () => {
    const first = await notesRepository.create({ content: 'primeira' })
    const second = await notesRepository.create({ content: 'segunda' })
    await render()
    await failToLoad()
    for (const note of [first, second, first]) {
      await act(async () => ws.openNote(note.id))
      await waitFor(() => textarea()!.value === note.content, note.content)
      expect(hidden()).toBe(false)
    }
  })

  it('the thumbnails of its images show, and follow what is typed', async () => {
    const assets = fakeAssets()
    assets.add(1)
    assets.add(2)
    await notesRepository.create({ content: assetRef(1) })
    await render()
    await failToLoad()
    await waitFor(() => thumbs().length === 1, 'the thumbnail')
    await type(`\n${assetRef(2)}`)
    await waitFor(() => thumbs().length === 2, 'the other one')
    expect(thumbs()).toEqual(['1 · imagem 1', '2 · imagem 2'])
  })

  it('changing modes back and forth neither hides, loses, repeats nor replaces anything', async () => {
    const note = await notesRepository.create({ content: '# a\r\nb' })
    await render()
    await failToLoad()
    await act(() => ws.saveNow())
    expect(await notesRepository.get(note.id)).toEqual(note)
    let expected = '# a\nb'
    for (const mode of ['markdown', 'visual', 'markdown', 'visual'] as const) {
      await setMode(mode)
      expect(hidden()).toBe(false)
      expect(textarea()!.value).toBe(expected)
      await type(` ${mode}`)
      expected += ` ${mode}`
    }
    await act(() => ws.saveNow())
    expect((await notesRepository.get(note.id))!.content).toBe(expected.replace('\n', '\r\n'))
    expect(await db.notes.count()).toBe(1)
    expect(await db.noteRevisions.count()).toBe(0)
    expect(requests).toBe(1)
  })
})
