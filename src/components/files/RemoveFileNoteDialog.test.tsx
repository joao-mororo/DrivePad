// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@/app/providers/ThemeProvider'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { CommandPalette } from '@/components/command-palette/CommandPalette'
import { Sidebar } from '@/components/layout/Sidebar'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { db } from '@/database/db'
import { openTextFiles } from '@/features/files/openFiles'
import { sessionHandles } from '@/services/files/fileAccess'
import { notesRepository } from '@/services/storage/notesRepository'
import { RemoveFileNoteDialog } from './RemoveFileNoteDialog'

/**
 * The screen over the real repositories: a note opened from a file of this computer is "removed from DrivePad",
 * after a confirmation that says the file stays; any other note is deleted at once, as before. The file's handle
 * records any method called on it: none may be.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}

let handleCalls: string[]
function trackedHandle(name: string) {
  const data: Record<string, unknown> = { kind: 'file', name }
  return new Proxy(data, {
    get(target, key) {
      if (typeof key === 'symbol' || key === 'then' || key in target) return typeof key === 'symbol' ? undefined : target[key]
      return () => {
        handleCalls.push(key)
        return Promise.reject(new DOMException(`${key} is not allowed here`, 'NotAllowedError'))
      }
    },
  }) as unknown as FileSystemFileHandle
}

beforeEach(async () => {
  handleCalls = []
  await Promise.all([db.notes.clear(), db.folders.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))
async function waitFor(check: () => unknown, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}
const rowEls = () => [...document.querySelectorAll<HTMLElement>('nav [data-row]')]
const row = (name: string) => rowEls().find((r) => r.querySelector('span[title]')?.textContent === name)!
const press = (el: Element, key: string) => act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
const rightClick = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
const menuItems = () => [...document.querySelectorAll('[role=menuitem]')].map((m) => m.textContent!.trim())
const menuItem = (name: string) => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((m) => m.textContent!.trim() === name)!
const button = (name: string) => [...document.querySelectorAll<HTMLElement>('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)
const click = (el: HTMLElement) => act(async () => el.click())
const dialog = () => document.querySelector('[role=dialog]')
/** The notice that says `text` (notices of earlier tests may still be around). */
const toastOf = (text: string) => [...document.querySelectorAll<HTMLElement>('[data-sonner-toast]')].find((t) => t.textContent!.includes(text))
const undoIn = (notice: HTMLElement) => [...notice.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent === 'Desfazer')!
/** Everything stored: what a cancel must leave as it was. */
const stored = async () => ({ notes: await db.notes.toArray(), queue: await db.syncQueue.toArray(), revisions: await db.noteRevisions.toArray() })

/** "notas.md" opened from the computer (with its handle, as "Open with" gives it), and an ordinary note. */
async function setup() {
  const bytes = new TextEncoder().encode('# Notas\n\ntexto do arquivo\n')
  // jsdom's File has no arrayBuffer, which is how DrivePad reads a file: given here as browsers have it.
  const file = Object.assign(new File([bytes], 'notas.md', { lastModified: 1_000 }), { arrayBuffer: async () => bytes.buffer })
  const { opened } = await openTextFiles([{ name: 'notas.md', file, handle: trackedHandle('notas.md') }], {
    notes: notesRepository,
    access: { sameEntry: async () => false },
    handles: sessionHandles,
  })
  const fromFile = opened[0].noteId
  const plain = (await notesRepository.create({ title: 'Lista', content: 'pão' })).id
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root.render(
      <ThemeProvider>
        <TooltipProvider>
          <WorkspaceProvider>
            <Sidebar />
            <CommandPalette />
            <RemoveFileNoteDialog />
            <Probe />
            <Toaster />
          </WorkspaceProvider>
        </TooltipProvider>
      </ThemeProvider>,
    ),
  )
  await waitFor(() => ws.ready && row('notas') && row('Lista'), 'the workspace')
  return { fromFile, plain }
}
const POINTS = [
  'A anotação será removida do DrivePad.',
  'Ela não tem cópia no Google Drive.',
  'O arquivo original no computador permanecerá intacto.',
]

describe('a note opened from a file of this computer', () => {
  it('is offered as "Remover do DrivePad…", explained before anything happens', async () => {
    await setup()
    await rightClick(row('notas'))
    await waitFor(() => menuItems().length > 0, 'the menu')
    expect(menuItems()).toContain('Remover do DrivePad… Del')
    expect(menuItems()).not.toContain('Excluir Del')
    await click(menuItem('Remover do DrivePad… Del'))
    await waitFor(() => dialog()?.textContent?.includes('Remover do DrivePad “notas”?'), 'the confirmation')
    expect([...dialog()!.querySelectorAll('li')].map((li) => li.textContent)).toEqual(POINTS)
    expect(document.activeElement!.textContent).toBe('Cancelar') // Enter by itself removes nothing
  })

  it('6. cancelling changes nothing at all (also when asked with the Delete key)', async () => {
    const { fromFile } = await setup()
    const before = await stored()
    await press(row('notas'), 'Delete')
    await waitFor(() => button('Remover do DrivePad'), 'the confirmation')
    expect((await db.notes.get(fromFile))!.deletedAt).toBeNull() // only asked, not done
    await click(button('Cancelar')!)
    await waitFor(() => !dialog(), 'the dialog to close')
    await tick()
    expect(await stored()).toEqual(before)
    expect(ws.dialog).toBeNull()
    expect(handleCalls).toEqual([])
  })

  it('confirmed: removed (queued for Drive), the notice says the file was not changed, and it can be undone', async () => {
    const { fromFile } = await setup()
    const link = (await db.notes.get(fromFile))!.localFile
    await press(row('notas'), 'Delete')
    await waitFor(() => button('Remover do DrivePad'), 'the confirmation')
    await click(button('Remover do DrivePad')!)
    await waitFor(async () => (await db.notes.get(fromFile))!.deletedAt !== null, 'the removal')
    expect((await db.syncQueue.toArray()).filter((q) => q.noteId === fromFile)).toMatchObject([{ operation: 'delete' }])
    await waitFor(() => toastOf('"notas" foi removida do DrivePad.'), 'the notice')
    expect(toastOf('"notas" foi removida do DrivePad.')!.textContent).toContain('O arquivo original no computador não foi alterado.')
    await waitFor(() => !row('notas'), 'the row to go')

    await click(undoIn(toastOf('"notas" foi removida do DrivePad.')!))
    await waitFor(async () => (await db.notes.get(fromFile))!.deletedAt === null, 'the note to be back')
    expect((await db.notes.get(fromFile))!.localFile).toEqual(link) // still tied to its file
    expect(handleCalls).toEqual([])
  })

  it('in the command palette: the same name and the same explanation, and Cancel goes back', async () => {
    const { fromFile } = await setup()
    const before = await stored()
    await act(async () => ws.setDialog({ type: 'command-palette' }))
    const field = () => document.querySelector<HTMLInputElement>('[aria-controls=command-palette-results]')!
    await waitFor(() => field(), 'the palette')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), 'notas')
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
    // The palette's own button (the sidebar's row has one with the same name).
    const actions = () => document.querySelector<HTMLElement>('[role=dialog] [aria-label="Ações de notas"]')
    await waitFor(actions, 'the result')
    await click(actions()!)
    const option = (text: string) => [...document.querySelectorAll<HTMLElement>('#command-palette-results [role=option]')].find((o) => o.textContent!.includes(text))
    await waitFor(() => option('Remover do DrivePad…'), 'the actions')
    expect(option('Excluir…')).toBeUndefined()
    await click(option('Remover do DrivePad…')!)
    await waitFor(() => dialog()?.textContent?.includes('Remover do DrivePad “notas”?'), 'the confirmation')
    expect([...dialog()!.querySelectorAll('li')].map((li) => li.textContent)).toEqual(POINTS)
    await click(button('Cancelar')!)
    await waitFor(() => option('Remover do DrivePad…'), 'the actions again')
    expect(await stored()).toEqual(before)
    expect((await db.notes.get(fromFile))!.deletedAt).toBeNull()
    expect(handleCalls).toEqual([])
  })
})

describe('any other note', () => {
  it('5. is still "Excluir", deleted at once without a dialog, with Undo', async () => {
    const { plain } = await setup()
    await rightClick(row('Lista'))
    await waitFor(() => menuItems().length > 0, 'the menu')
    expect(menuItems()).toContain('Excluir Del')
    expect(menuItems()).not.toContain('Remover do DrivePad… Del')
    await press(document.activeElement!, 'Escape')
    await waitFor(() => menuItems().length === 0, 'the menu to close')

    await press(row('Lista'), 'Delete')
    await waitFor(async () => (await db.notes.get(plain))!.deletedAt !== null, 'the deletion')
    expect(dialog()).toBeNull()
    await waitFor(() => toastOf('"Lista" foi excluída.'), 'the notice')
    expect(toastOf('"Lista" foi excluída.')!.textContent).not.toContain('arquivo original')
    await click(undoIn(toastOf('"Lista" foi excluída.')!))
    await waitFor(async () => (await db.notes.get(plain))!.deletedAt === null, 'the note to be back')
  })
})
