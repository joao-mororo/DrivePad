// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { db } from '@/database/db'
import { RELEASE_DELAY_MS } from '@/features/assets/assetImages'
import { optimizeImage } from '@/features/assets/imageOptimization'
import { imagePicker } from '@/features/assets/insertImages'
import { AssetStorageError, assetsRepository } from '@/services/storage/assetsRepository'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { assetId, assetRef, fakeAssets } from '@/test/assets'
import { png } from '@/test/images'
import type { Asset } from '@/types/asset'
import type { EditorMode } from '@/types/settings'

/**
 * Putting images into a note from the editor (docs/ARCHITECTURE.md §11.9): picked, pasted or dropped, in both modes.
 * The text of the note is never at stake: an image that cannot be stored is only a message.
 */

// Optimizing runs as in the app (here: no canvas, so the original is kept), unless a test holds it.
vi.mock('@/features/assets/imageOptimization', async (load) => {
  const real = await load<typeof import('@/features/assets/imageOptimization')>()
  return { ...real, optimizeImage: vi.fn(real.optimizeImage) }
})

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// Browsers have it; jsdom's Blob does not.
Blob.prototype.arrayBuffer ??= function (this: Blob) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(this)
  })
}
let root: Root
let ws: ReturnType<typeof useWorkspace>
let assets: ReturnType<typeof fakeAssets>
let create: ReturnType<typeof storing>
let toasts: Record<'error' | 'info' | 'warning', ReturnType<typeof vi.fn>>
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
const content = () => document.querySelector<HTMLElement>('.cm-content')
const input = () => document.querySelector<HTMLInputElement>('input[type="file"]')!
const overlay = () => [...document.querySelectorAll('[aria-hidden]')].find((el) => /Solte|Markdown/.test(el.textContent ?? ''))
const imageButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Inserir imagem"]')
const setMode = (editorMode: EditorMode) => act(() => settingsRepository.updatePreferences({ editorMode }))
const text = () => ws.editorRef.current!.surface!.getText()
const stored = async (id: string) => (await notesRepository.get(id))!.content

const image = (name = 'foto.png', shade = 0) => new File([png(3, 2, shade)], name, { type: 'image/png' })

/** What `assetsRepository.create` stores, in memory (jsdom keeps no Blob in IndexedDB). The same bytes: the same asset. */
function storing() {
  const byHash = new Map<string, Asset>()
  return vi.spyOn(assetsRepository, 'create').mockImplementation(async (validated) => {
    const known = byHash.get(validated.sha256)
    if (known) return known
    const n = byHash.size + 1
    assets.add(n, { sha256: validated.sha256, width: validated.width, height: validated.height })
    const asset = { id: assetId(n), mime: validated.mime, size: validated.size, sha256: validated.sha256, width: validated.width, height: validated.height } as Asset
    byHash.set(validated.sha256, asset)
    return asset
  })
}

async function pick(...files: File[]) {
  await act(async () => {
    Object.defineProperty(input(), 'files', { value: files, configurable: true })
    input().dispatchEvent(new Event('change', { bubbles: true }))
  })
}
function transfer({ files = [] as File[], text = '' } = {}) {
  return { files, types: [...(files.length ? ['Files'] : []), ...(text ? ['text/plain'] : [])], getData: (t: string) => (t === 'text/plain' ? text : ''), dropEffect: 'none' }
}
function paste(target: Element, data: ReturnType<typeof transfer>) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: data })
  target.dispatchEvent(event)
  return event
}
function drag(target: Element, type: 'dragenter' | 'dragover' | 'drop' | 'dragleave', data: ReturnType<typeof transfer>, at = { clientX: 1, clientY: 1 }) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, { dataTransfer: { value: data }, clientX: { value: at.clientX }, clientY: { value: at.clientY } })
  target.dispatchEvent(event)
  return event
}
const inserted = (n: number) => waitFor(() => text().includes(assetId(n)), `image ${n} in the text`)

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
  await settingsRepository.updatePreferences({ editorMode: 'markdown' })
  assets = fakeAssets()
  create = storing()
  toasts = { error: vi.spyOn(toast, 'error'), info: vi.spyOn(toast, 'info'), warning: vi.spyOn(toast, 'warning') } as never
})
afterEach(async () => {
  await act(async () => root.unmount())
  await pause(RELEASE_DELAY_MS + 50)
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('picking files, traditional mode', () => {
  it('in the middle of the text, at the caret, on its own line; the rest of the text and the caret as they were', async () => {
    const note = await notesRepository.create({ content: 'Primeira linha\nantes depois' })
    await render()
    expect(imageButton()).not.toBeNull()
    textarea()!.setSelectionRange(20, 20) // after "antes"
    const opened = vi.spyOn(input(), 'click').mockImplementation(() => {})
    await act(async () => imageButton()!.click())
    expect(opened).toHaveBeenCalled()
    await pick(image())
    await inserted(1)
    expect(textarea()!.value).toBe(`Primeira linha\nantes\n${assetRef(1, '')}\n depois`)
    expect(textarea()!.selectionStart).toBe(`Primeira linha\nantes\n${assetRef(1, '')}\n`.length)
    // Saved as anything typed.
    await act(() => ws.saveNow())
    expect(await stored(note.id)).toBe(textarea()!.value)
    expect(toasts.error).not.toHaveBeenCalled()
  })

  it('several at once, in order, one per line; the same image twice is one asset', async () => {
    await notesRepository.create({ content: '' })
    await render()
    await pick(image('a.png', 1), image('b.png', 2), image('a de novo.png', 1))
    await inserted(2)
    expect(textarea()!.value).toBe([assetRef(1, ''), assetRef(2, ''), assetRef(1, '')].join('\n'))
    expect(create).toHaveBeenCalledTimes(3)
  })

  it('a selection is replaced by the image, like typed text', async () => {
    await notesRepository.create({ content: 'um\nTROCAR\ndois' })
    await render()
    textarea()!.setSelectionRange(3, 9)
    await pick(image())
    await inserted(1)
    expect(textarea()!.value).toBe(`um\n${assetRef(1, '')}\ndois`)
  })

  it('incompatible and too large: said with the name, and the good ones inserted anyway', async () => {
    await notesRepository.create({ content: 'texto' })
    await render()
    textarea()!.setSelectionRange(5, 5)
    const pdf = new File(['%PDF'], 'contrato.pdf', { type: 'application/pdf' })
    const huge = new File([new Uint8Array(11 * 1024 * 1024)], 'enorme.png', { type: 'image/png' })
    await pick(pdf, image(), huge)
    await inserted(1)
    expect(textarea()!.value).toBe(`texto\n${assetRef(1, '')}`)
    expect(toasts.error).toHaveBeenCalledTimes(1)
    const [title, { description }] = toasts.error.mock.calls[0] as [string, { description: string }]
    expect(title).toBe('2 arquivos não foram inseridos')
    expect(description).toMatch(/contrato\.pdf: .+\nenorme\.png: .+/)
  })

  it('one refused alone: its name in the title', async () => {
    await notesRepository.create({ content: 'texto' })
    await render()
    await pick(new File(['oi'], 'notas.txt', { type: 'text/plain' }))
    await waitFor(() => toasts.error.mock.calls.length > 0, 'the message')
    expect(toasts.error.mock.calls[0][0]).toBe('Não foi possível inserir “notas.txt”')
    expect(textarea()!.value).toBe('texto')
  })

  it('no room on the device: a message, and the text untouched', async () => {
    const note = await notesRepository.create({ content: 'texto' })
    await render()
    create.mockRejectedValue(new AssetStorageError('quota', new Error('QuotaExceededError')))
    await pick(image())
    await waitFor(() => toasts.error.mock.calls.length > 0, 'the message')
    expect(toasts.error.mock.calls[0][1]).toEqual({ description: 'Não há espaço neste dispositivo para guardar a imagem.' })
    expect(textarea()!.value).toBe('texto')
    await act(() => ws.saveNow())
    expect(await stored(note.id)).toBe('texto')
  })

  it('the other note was opened while storing: nothing is put in either', async () => {
    const first = await notesRepository.create({ content: 'primeira' })
    const second = await notesRepository.create({ content: 'segunda' })
    await render()
    await act(async () => ws.openNote(first.id))
    await waitFor(() => textarea()?.value === 'primeira', 'the first note')
    let finish!: () => void
    const original = create.getMockImplementation()!
    create.mockImplementation((v) => new Promise((resolve) => (finish = () => resolve(original(v)))))
    await pick(image())
    await waitFor(() => !!finish, 'the image being stored')
    await act(async () => ws.openNote(second.id))
    await waitFor(() => textarea()?.value === 'segunda', 'the second note')
    await act(async () => finish())
    await waitFor(() => toasts.warning.mock.calls.length > 0, 'the warning')
    expect(toasts.warning.mock.calls[0][0]).toBe('A imagem não foi inserida')
    expect(textarea()!.value).toBe('segunda')
    await act(() => ws.saveNow())
    expect(await stored(first.id)).toBe('primeira')
    expect(await stored(second.id)).toBe('segunda')
  })

  it('the other note was opened while the image was being optimized: not stored, not inserted, said so', async () => {
    const first = await notesRepository.create({ content: 'primeira' })
    const second = await notesRepository.create({ content: 'segunda' })
    await render()
    await act(async () => ws.openNote(first.id))
    await waitFor(() => textarea()?.value === 'primeira', 'the first note')
    let finish!: () => void
    vi.mocked(optimizeImage).mockImplementationOnce((image) => new Promise((resolve) => (finish = () => resolve({ image, outcome: 'optimized' }))))
    await pick(image())
    await waitFor(() => !!finish, 'the image being optimized')
    await act(async () => ws.openNote(second.id))
    await waitFor(() => textarea()?.value === 'segunda', 'the second note')
    await act(async () => finish())
    await waitFor(() => toasts.warning.mock.calls.length > 0, 'the warning')
    expect(toasts.warning.mock.calls[0][0]).toBe('A imagem não foi inserida')
    expect(create).not.toHaveBeenCalled()
    expect(textarea()!.value).toBe('segunda')
    await act(() => ws.saveNow())
    expect(await stored(first.id)).toBe('primeira')
  })

  it('the note was deleted while storing: nothing is put anywhere', async () => {
    const doomed = await notesRepository.create({ content: 'apagar' })
    await notesRepository.create({ content: 'outra' })
    await render()
    await act(async () => ws.openNote(doomed.id))
    await waitFor(() => textarea()?.value === 'apagar', 'the note')
    let finish!: () => void
    const original = create.getMockImplementation()!
    create.mockImplementation((v) => new Promise((resolve) => (finish = () => resolve(original(v)))))
    await pick(image())
    await waitFor(() => !!finish, 'the image being stored')
    await act(async () => void (await ws.deleteNote(doomed.id)))
    await waitFor(() => ws.activeNote?.id !== doomed.id, 'another note')
    await act(async () => finish())
    await waitFor(() => toasts.warning.mock.calls.length > 0, 'the warning')
    expect(text()).not.toContain(assetId(1))
  })

  it('a plain-text note takes no images: the menu says so and nothing is opened', async () => {
    const txt = await notesRepository.create({ content: 'texto', format: 'text' })
    await render()
    await act(async () => ws.openNote(txt.id))
    await waitFor(() => ws.activeNote?.id === txt.id, 'the .txt note')
    expect(imageButton()).toBeNull()
    const opened = vi.spyOn(input(), 'click').mockImplementation(() => {})
    await act(async () => imagePicker.open())
    expect(opened).not.toHaveBeenCalled()
    expect(toasts.info).toHaveBeenCalledWith('Imagens só podem ser inseridas em anotações Markdown.')
  })
})

describe('pasting', () => {
  it('an image: stored and inserted at the caret, the browser\'s own paste prevented', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    textarea()!.setSelectionRange(1, 1)
    let event!: Event
    await act(async () => void (event = paste(textarea()!, transfer({ files: [image('image.png')] }))))
    expect(event.defaultPrevented).toBe(true)
    await inserted(1)
    expect(textarea()!.value).toBe(`a\n${assetRef(1, '')}\nb`)
  })

  it('text (even with a picture of it, as spreadsheets do): left to the editor as always', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    let event!: Event
    await act(async () => void (event = paste(textarea()!, transfer({ text: 'A1\tB1', files: [image('image.png')] }))))
    expect(event.defaultPrevented).toBe(false)
    await act(async () => void (event = paste(textarea()!, transfer({ text: 'só texto' }))))
    expect(event.defaultPrevented).toBe(false)
    await pause(50)
    expect(create).not.toHaveBeenCalled()
  })

  it('outside the editor (the title, a dialog): not taken', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    const elsewhere = document.body.appendChild(document.createElement('input'))
    const event = paste(elsewhere, transfer({ files: [image()] }))
    expect(event.defaultPrevented).toBe(false)
  })
})

describe('dropping', () => {
  it('files: a discreet sign while over the editor, then inserted', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    textarea()!.setSelectionRange(2, 2)
    const data = transfer({ files: [image()] })
    await act(async () => void drag(textarea()!, 'dragenter', data))
    let over!: Event
    await act(async () => void (over = drag(textarea()!, 'dragover', data)))
    expect(over.defaultPrevented).toBe(true)
    expect(data.dropEffect).toBe('copy')
    expect(overlay()?.textContent).toBe('Solte para inserir')
    let drop!: Event
    await act(async () => void (drop = drag(textarea()!, 'drop', data)))
    expect(drop.defaultPrevented).toBe(true)
    expect(overlay()).toBeUndefined()
    await inserted(1)
    expect(textarea()!.value).toBe(`ab\n${assetRef(1, '')}`)
  })

  it('leaving without dropping: the sign goes, nothing changes', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    const data = transfer({ files: [image()] })
    await act(async () => void drag(textarea()!, 'dragover', data))
    expect(overlay()).toBeDefined()
    await act(async () => void drag(textarea()!, 'dragleave', data))
    expect(overlay()).toBeUndefined()
    expect(textarea()!.value).toBe('ab')
  })

  it('text being moved: not touched at all', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    const data = transfer({ text: 'a' })
    let over!: Event
    await act(async () => void (over = drag(textarea()!, 'dragover', data)))
    expect(over.defaultPrevented).toBe(false)
    expect(overlay()).toBeUndefined()
  })

  it('an incompatible file: refused, with its name', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    const data = transfer({ files: [new File(['x'], 'planilha.xlsx', { type: 'application/vnd.ms-excel' })] })
    await act(async () => void drag(textarea()!, 'drop', data))
    await waitFor(() => toasts.error.mock.calls.length > 0, 'the message')
    expect(toasts.error.mock.calls[0][0]).toBe('Não foi possível inserir “planilha.xlsx”')
    expect(textarea()!.value).toBe('ab')
  })

  it('on a plain-text note: never as bytes in the text; said why', async () => {
    const txt = await notesRepository.create({ content: 'texto', format: 'text' })
    await render()
    await act(async () => ws.openNote(txt.id))
    await waitFor(() => ws.activeNote?.id === txt.id, 'the .txt note')
    const data = transfer({ files: [image()] })
    let over!: Event
    await act(async () => void (over = drag(textarea()!, 'dragover', data)))
    expect(over.defaultPrevented).toBe(true)
    expect(data.dropEffect).toBe('none')
    await act(async () => void drag(textarea()!, 'drop', data))
    expect(toasts.info).toHaveBeenCalledWith('Imagens só podem ser inseridas em anotações Markdown.')
    expect(textarea()!.value).toBe('texto')
    expect(create).not.toHaveBeenCalled()
  })
})

describe('visual mode', () => {
  beforeEach(() => settingsRepository.updatePreferences({ editorMode: 'visual' }))
  const loaded = () => waitFor(() => !!content(), 'the visual editor')

  it('picked: at the caret, shown as the image, the text around it intact', async () => {
    const note = await notesRepository.create({ content: 'Antes\ndepois' })
    await render()
    await loaded()
    const surface = ws.editorRef.current!.surface!
    await act(async () => surface.revealRange(5, 5))
    vi.spyOn(input(), 'click').mockImplementation(() => {})
    await act(async () => imagePicker.open())
    await pick(image())
    await inserted(1)
    expect(text()).toBe(`Antes\n${assetRef(1, '')}\ndepois`)
    await waitFor(() => document.querySelectorAll('.md-asset').length === 1, 'the image shown')
    await act(() => ws.saveNow())
    expect(await stored(note.id)).toBe(text())
  })

  it('pasted: the image; text: the editor\'s own paste', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    await loaded()
    const event = paste(content()!, transfer({ files: [image()] }))
    expect(event.defaultPrevented).toBe(true)
    await inserted(1)
    // Text: CodeMirror's own paste, as before.
    await act(async () => void paste(content()!, transfer({ text: 'colado' })))
    expect(text()).toContain('colado')
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('dropped: never the file\'s bytes as text', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    await loaded()
    const before = text()
    await act(async () => void drag(content()!, 'drop', transfer({ files: [image()] })))
    await inserted(1)
    expect(text().replace(/\n?!\[\]\(drivepad-asset:[^)]+\)\n?/, '')).toBe(before)
  })

  it('switching to the traditional mode right after: the image is in the text', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    await loaded()
    await pick(image())
    await inserted(1)
    await setMode('markdown')
    await waitFor(() => !!textarea(), 'the textarea')
    expect(textarea()!.value).toContain(assetRef(1, ''))
  })
})

describe('menus', () => {
  it('"Inserir imagem" from anywhere opens the picker of the editor on screen', async () => {
    await notesRepository.create({ content: 'ab' })
    await render()
    const opened = vi.spyOn(input(), 'click').mockImplementation(() => {})
    await act(async () => imagePicker.open())
    expect(opened).toHaveBeenCalledTimes(1)
    expect(input().accept).toBe('image/png,image/jpeg,image/webp,image/gif')
    expect(input().multiple).toBe(true)
  })
})
