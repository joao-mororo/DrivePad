// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@/app/providers/ThemeProvider'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { TooltipProvider } from '@/components/ui/tooltip'
import { db } from '@/database/db'
import { notesRepository } from '@/services/storage/notesRepository'
import { formatFull } from '@/utils/date'
import { TopBar } from './TopBar'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}
beforeEach(() => Promise.all([db.notes.clear(), db.syncQueue.clear(), db.settings.clear()]))
afterEach(async () => {
  vi.restoreAllMocks()
  await act(async () => root.unmount())
  document.body.replaceChildren()
})
async function waitFor(check: () => unknown) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))
  }
  throw new Error('timed out')
}
async function render() {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root.render(
      <ThemeProvider>
        <TooltipProvider>
          <WorkspaceProvider>
            <TopBar />
            <Probe />
          </WorkspaceProvider>
        </TooltipProvider>
      </ThemeProvider>,
    ),
  )
  await waitFor(() => ws.ready && ws.activeNote !== undefined)
}
const edited = () => document.querySelector<HTMLElement>('[data-edited]')

it('when the note was edited is next to the sync state, after the menus', async () => {
  const note = await notesRepository.create({ content: 'um' })
  const updatedAt = Date.now() - 5 * 60_000
  await db.notes.update(note.id, { updatedAt })
  await render()
  await waitFor(() => edited()?.textContent === 'Editado há 5 minutos')
  expect(edited()!.previousElementSibling!.textContent).toContain('Salvo localmente')
  expect(document.querySelector('[role=menubar]')!.compareDocumentPosition(edited()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

  // A tap (no hovering on touch screens) shows the exact time.
  await act(async () => edited()!.click())
  expect(document.querySelector('[role=tooltip]')!.textContent).toContain(formatFull(updatedAt))

  // The same updates as ever: when the caret moves, and when the note is saved.
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000)
  await act(async () => void document.dispatchEvent(new Event('selectionchange')))
  expect(edited()!.textContent).toBe('Editado há 15 minutos')
  vi.restoreAllMocks()
  await act(async () => void (await notesRepository.updateContent(note.id, 'dois')))
  await waitFor(() => edited()!.textContent === 'Editado agora')
})

it('without an open note there is nothing to say', async () => {
  await render()
  expect(edited()).toBeNull()
})
