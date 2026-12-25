// @vitest-environment jsdom
import '@/test/dom'
import { unzipSync } from 'fflate'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@/app/providers/ThemeProvider'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { Sidebar } from '@/components/layout/Sidebar'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { db } from '@/database/db'
import { MISSING_REPORT } from '@/features/export/folderZip'
import { foldersRepository } from '@/services/storage/foldersRepository'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { fakeAssets, assetId, assetRef } from '@/test/assets'
import { FolderZipDialog } from './FolderZipDialog'

/** "Baixar como ZIP" on the real screen over the real repositories (images: `fakeAssets`, jsdom cannot store them). */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}

/** What the browser was given to download. */
let downloads: { name: string; blob: Blob; url: string }[]
let revoked: string[]
beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.folders.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
  downloads = []
  revoked = []
  catchDownloads()
})
/** Blob addresses and link clicks, recorded instead of done. */
function catchDownloads() {
  const urls = new Map<string, Blob>()
  URL.createObjectURL = (blob) => {
    const url = `blob:test/${urls.size + 1}`
    urls.set(url, blob as Blob)
    return url
  }
  URL.revokeObjectURL = (url) => void revoked.push(url)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ name: this.download, url: this.href, blob: urls.get(this.href)! })
  })
}
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))
async function waitFor(check: () => unknown, what: string) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}
const rowEls = () => [...document.querySelectorAll<HTMLElement>('nav [data-row]')]
const row = (name: string) => rowEls().find((r) => (r.getAttribute('aria-label') ?? r.textContent ?? '').includes(name))!
const rightClick = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
const menuItem = (name: string) => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((m) => m.textContent!.trim() === name)
const button = (name: string) => [...document.querySelectorAll<HTMLElement>('[role=dialog] button')].find((b) => b.textContent === name)
const click = (el: HTMLElement) => act(async () => el.click())
const dialog = () => document.querySelector('[role=dialog]')
/** jsdom's Blob has no arrayBuffer: read as the browser would. */
const bytesOf = (blob: Blob) =>
  new Promise<Uint8Array>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.readAsArrayBuffer(blob)
  })
const unzip = async (blob: Blob) => {
  const files = unzipSync(await bytesOf(blob))
  return { names: Object.keys(files).sort(), text: (path: string) => new TextDecoder().decode(files[path]) }
}
/** Everything stored: what exporting must leave as it was. */
const stored = async () => Object.fromEntries(await Promise.all(db.tables.map(async (t) => [t.name, await t.toArray()] as const)))

async function folder(name: string, parentId: string | null = null) {
  const made = await foldersRepository.create({ name, parentId })
  if (!made.ok) throw new Error(made.error)
  return made.value.id
}
async function render() {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root.render(
      <ThemeProvider>
        <TooltipProvider>
          <WorkspaceProvider>
            <Sidebar />
            <FolderZipDialog />
            <Probe />
            <Toaster />
          </WorkspaceProvider>
        </TooltipProvider>
      </ThemeProvider>,
    ),
  )
  await waitFor(() => ws.ready && ws.activeNote !== undefined && ws.folders.list.length > 0, 'the workspace')
}
async function setup() {
  const docs = await folder('Documentos')
  const projects = await folder('Projetos', docs)
  await notesRepository.create({ title: 'Anotação 1', content: '# Um', folderId: docs })
  await notesRepository.create({ title: 'Projeto A', content: 'pa', folderId: projects })
  const open = await notesRepository.create({ title: 'Aberta', content: 'na raiz' })
  await settingsRepository.recordOpenedNote(open.id)
  await render()
  await act(async () => ws.openNote(open.id))
  await waitFor(() => ws.activeNote?.id === open.id && row('Documentos'), 'the tree')
  return { docs, open }
}
async function fromMenu(name = 'Documentos') {
  await rightClick(row(name))
  await waitFor(() => menuItem('Baixar como ZIP'), 'the menu')
  await click(menuItem('Baixar como ZIP')!)
}

describe('Baixar como ZIP', () => {
  it('from the folder menu: downloads DrivePad-<pasta>.zip with the folder, and leaves the screen and the data as they were', async () => {
    const { open } = await setup()
    const expanded = [...ws.folders.expanded].sort()
    const before = await stored()
    vi.useFakeTimers({ shouldAdvanceTime: true })

    await fromMenu()
    await waitFor(() => downloads.length === 1, 'the download')
    expect(downloads[0].name).toBe('DrivePad-Documentos.zip')
    const { names, text } = await unzip(downloads[0].blob)
    expect(names).toEqual(['Documentos/', 'Documentos/Anotação 1.md', 'Documentos/Projetos/', 'Documentos/Projetos/Projeto A.md'])
    expect(text('Documentos/Anotação 1.md')).toBe('# Um')
    await waitFor(() => !dialog(), 'the dialog to close')
    await waitFor(() => document.body.textContent!.includes('"DrivePad-Documentos.zip" foi gerado.'), 'the notice')

    expect(ws.activeNote?.id).toBe(open.id)
    expect([...ws.folders.expanded].sort()).toEqual(expanded)
    expect(await stored()).toEqual(before)
    // The address of the file lives until the browser surely has it, and no longer.
    expect(revoked).toEqual([])
    await act(async () => void vi.advanceTimersByTime(60_000))
    expect(revoked).toEqual([downloads[0].url])
  })

  it('from the actions button of the row (what touch screens have)', async () => {
    await setup()
    const actions = document.querySelector<HTMLElement>('[aria-label="Ações da pasta Documentos"]')!
    await act(async () => void actions.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })))
    await waitFor(() => menuItem('Baixar como ZIP'), 'the menu')
    await click(menuItem('Baixar como ZIP')!)
    await waitFor(() => downloads.length === 1, 'the download')
    expect(downloads[0].name).toBe('DrivePad-Documentos.zip')
  })

  it('cancelled while it reads: nothing is downloaded', async () => {
    await setup()
    let release!: () => void
    const listActive = foldersRepository.listActive.bind(foldersRepository)
    vi.spyOn(foldersRepository, 'listActive').mockImplementation(async () => {
      await new Promise<void>((resolve) => (release = resolve))
      return listActive()
    })
    await fromMenu()
    await waitFor(() => dialog()?.textContent?.includes('Lendo a pasta…'), 'the progress')
    expect(document.querySelector('[role=progressbar]')).not.toBeNull()
    await click(button('Cancelar')!)
    await waitFor(() => !dialog(), 'the dialog to close')
    release()
    for (let i = 0; i < 10; i++) await tick()
    expect(downloads).toEqual([])
  })

  it('with images that are not here: says which, makes nothing unless asked, and then says so in the ZIP', async () => {
    const images = fakeAssets()
    catchDownloads() // fakeAssets has its own blob addresses
    const docs = await folder('Documentos')
    images.add(1, { originalName: 'boa.png' })
    await notesRepository.create({ title: 'Fotos', content: `${assetRef(1, 'boa')}\n${assetRef(2, 'sumiu')}`, folderId: docs })
    await render()
    await waitFor(() => row('Documentos'), 'the tree')
    // jsdom's Blob cannot be read as a stream: given as the browser would.
    const blob = await images.getBlob(assetId(1))
    const bytes = await bytesOf(blob!)
    Object.assign(blob!, { stream: () => new ReadableStream({ start: (c) => (c.enqueue(bytes), c.close()) }) })

    await fromMenu()
    await waitFor(() => dialog()?.textContent?.includes('Algumas imagens não estão neste dispositivo'), 'the warning')
    expect(dialog()!.textContent).toContain('Fotos.md: “sumiu”')
    expect(downloads).toEqual([])
    await click(button('Cancelar')!)
    await waitFor(() => !dialog(), 'the dialog to close')
    expect(downloads).toEqual([])

    await fromMenu()
    await waitFor(() => button('Baixar sem elas'), 'the warning')
    await click(button('Baixar sem elas')!)
    await waitFor(() => downloads.length === 1, 'the download')
    const { names, text } = await unzip(downloads[0].blob)
    expect(names).toEqual(['Documentos/', 'Documentos/Assets/', 'Documentos/Assets/boa.png', 'Documentos/Fotos.md', `Documentos/${MISSING_REPORT}`])
    expect(text(`Documentos/${MISSING_REPORT}`)).toContain('- Fotos.md: “sumiu”')
  })
})
