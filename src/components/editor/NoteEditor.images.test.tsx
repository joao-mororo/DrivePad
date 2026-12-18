// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { db } from '@/database/db'
import { RELEASE_DELAY_MS } from '@/features/assets/assetImages'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { assetId, assetRef, fakeAssets, finishLoading } from '@/test/assets'
import type { EditorMode } from '@/types/settings'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
let assets: ReturnType<typeof fakeAssets>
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
const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')!
const strip = () => document.querySelector('[aria-label="Imagens da anotação"]')
const thumbs = () => [...(strip()?.querySelectorAll('button') ?? [])]
const captions = () => thumbs().map((b) => b.textContent)
const states = () => thumbs().map((b) => b.querySelector('[data-state]')!.getAttribute('data-state'))
const images = () => [...(strip()?.querySelectorAll('img') ?? [])]
const showing = (...expected: string[]) => waitFor(() => JSON.stringify(captions()) === JSON.stringify(expected), `thumbnails ${expected} (there are ${captions()})`)
const loaded = () => waitFor(() => states().every((s) => s !== 'loading'), 'the images')
const setText = (text: string) =>
  act(async () => {
    textarea().value = text
    textarea().dispatchEvent(new Event('input', { bubbles: true }))
  })
const setMode = (editorMode: EditorMode) => act(() => settingsRepository.updatePreferences({ editorMode }))

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
  await settingsRepository.updatePreferences({ editorMode: 'markdown' })
  assets = fakeAssets()
})
afterEach(async () => {
  await act(async () => root.unmount())
  await pause(RELEASE_DELAY_MS + 50)
  expect(assets.live.size).toBe(0)
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('thumbnails in the traditional mode', () => {
  it('one per reference, in the order of the text, with the line each one is in', async () => {
    assets.add(1)
    assets.add(2)
    const content = `# Viagem\n\n${assetRef(2, 'Praia')}\ntexto ${assetRef(1, '')}\n\n${assetRef(2, 'Praia de novo')}`
    const note = await notesRepository.create({ content })
    await render()
    await showing('3 · Praia', '4 · Imagem', '6 · Praia de novo')
    await loaded()
    expect(states()).toEqual(['ready', 'ready', 'ready'])
    expect(images()[0].src).toBe(images()[2].src)
    expect(assets.getBlob).toHaveBeenCalledTimes(2)
    expect(thumbs()[0].getAttribute('aria-label')).toBe('Ir para Praia, linha 3')
    // The source stays what it is: in a textarea, whole, and not saved again.
    expect(textarea().value).toBe(content)
    await act(() => ws.saveNow())
    expect(await notesRepository.get(note.id)).toEqual(note)
  })

  it('follows what is typed, moved and deleted, without loading again what stays', async () => {
    for (const n of [1, 2, 3]) assets.add(n)
    await notesRepository.create({ content: assetRef(1) })
    await render()
    await showing('1 · imagem 1')
    await loaded()
    const [first] = images()
    await setText(`novo\n${assetRef(1)} ${assetRef(2)}`)
    await showing('2 · imagem 1', '2 · imagem 2')
    expect(images()[0]).toBe(first)
    await setText(`${assetRef(3)}\n${assetRef(2)}\n${assetRef(1)}`)
    await showing('1 · imagem 3', '2 · imagem 2', '3 · imagem 1')
    await loaded()
    expect(assets.getBlob.mock.calls.map(([id]) => id)).toEqual([assetId(1), assetId(2), assetId(3)])
    await setText(`${assetRef(3)}\n\n    ${assetRef(2)}`) // now in code
    await showing('1 · imagem 3')
    await setText('nada')
    await waitFor(() => strip() === null, 'the strip to go')
  })

  it('a click takes the caret to the reference, as the text is at that moment', async () => {
    assets.add(1)
    assets.add(2)
    const text = `um\n${assetRef(1)}\ndois ${assetRef(2)}\n${assetRef(1)}`
    await notesRepository.create({ content: text })
    await render()
    await showing('2 · imagem 1', '3 · imagem 2', '4 · imagem 1')
    const click = async (i: number) => {
      await act(async () => {
        thumbs()[i].focus()
        thumbs()[i].click()
      })
      expect(document.activeElement).toBe(textarea())
      expect(textarea().selectionEnd).toBe(textarea().selectionStart)
      return textarea().selectionStart
    }
    expect(await click(1)).toBe(text.indexOf(assetRef(2)))
    expect(await click(2)).toBe(text.lastIndexOf(assetRef(1)))
    expect(await click(0)).toBe(text.indexOf(assetRef(1)))
    // Before the strip had the time to follow.
    await setText(`mais texto antes\n${text}`)
    expect(await click(1)).toBe(textarea().value.indexOf(assetRef(2)))
    expect(textarea().value).toBe(`mais texto antes\n${text}`)
  })

  it('missing and unreadable images, each told apart', async () => {
    assets.add(1)
    await notesRepository.create({ content: `${assetRef(1)} ${assetRef(7)}` })
    await render()
    await showing('1 · imagem 1', '1 · imagem 7')
    await loaded()
    expect(states()).toEqual(['ready', 'unavailable'])
    await act(async () => finishLoading(images()[0], 0, 0))
    expect(states()).toEqual(['invalid', 'unavailable'])
    expect(thumbs().map((b) => b.getAttribute('aria-label'))).toEqual(['Ir para imagem 1, linha 1 (imagem inválida)', 'Ir para imagem 7, linha 1 (indisponível neste dispositivo)'])
    await act(async () => thumbs()[1].click())
    expect(textarea().selectionStart).toBe(assetRef(1).length + 1)
  })

  it('nothing for notes without images, external images or plain-text notes', async () => {
    await notesRepository.create({ content: '# Oi\n![a](https://x.com/a.png)' })
    const txt = await notesRepository.create({ content: assetRef(1), format: 'text' })
    await render()
    await pause(50)
    expect(strip()).toBeNull()
    await act(async () => ws.openNote(txt.id))
    await waitFor(() => textarea().value === assetRef(1), 'the .txt note')
    await pause(50)
    expect(strip()).toBeNull()
    expect(assets.getMany).not.toHaveBeenCalled()
  })

  it('follows a version that comes from elsewhere', async () => {
    assets.add(1)
    assets.add(2)
    const note = await notesRepository.create({ content: assetRef(1) })
    await render()
    await showing('1 · imagem 1')
    await act(async () => void (await notesRepository.updateContent(note.id, `oi\n${assetRef(2)}`)))
    await showing('2 · imagem 2')
  })

  it('going quickly through notes ends with the images of the last one', async () => {
    for (let n = 1; n <= 8; n++) assets.add(n)
    const notes = []
    for (let n = 1; n <= 8; n++) notes.push(await notesRepository.create({ content: assetRef(n) }))
    await render()
    for (const note of notes) await act(async () => ws.openNote(note.id))
    await showing('1 · imagem 8')
    await loaded()
    await pause(RELEASE_DELAY_MS + 50)
    expect([...assets.live.keys()]).toEqual([images()[0].src])
  })

  it('a document with 300 images: one query about them, each read once, however much is typed', async () => {
    for (let n = 0; n < 300; n++) assets.add(n)
    const text = Array.from({ length: 300 }, (_, n) => `parágrafo ${n}\n${assetRef(n)}`).join('\n')
    await notesRepository.create({ content: text })
    await render()
    await waitFor(() => thumbs().length === 300, 'the thumbnails')
    await loaded()
    for (let i = 0; i < 5; i++) {
      await setText(`${'x'.repeat(i)}\n${text}`)
      await pause(250)
    }
    expect(assets.getMany).toHaveBeenCalledTimes(1)
    expect(assets.getBlob).toHaveBeenCalledTimes(300)
  })
})

describe('between modes', () => {
  it('the same image is not read again, and the text is untouched', async () => {
    assets.add(1)
    const content = `a ${assetRef(1, 'Praia', '#w=80')}\r\n\r\n![x](https://x.com/a.png)`
    const note = await notesRepository.create({ content })
    await render()
    await showing('1 · Praia')
    await loaded()
    const address = images()[0].src
    const visual = () => document.querySelector<HTMLImageElement>('.md-asset img')
    for (let i = 0; i < 2; i++) {
      await setMode('visual')
      await waitFor(() => visual() !== null, 'the visual editor')
      expect(visual()!.src).toBe(address)
      expect(strip()).toBeNull()
      await setMode('markdown')
      await showing('1 · Praia')
    }
    expect(assets.getBlob).toHaveBeenCalledTimes(1)
    await act(() => ws.saveNow())
    expect(await notesRepository.get(note.id)).toEqual(note)
  })
})
