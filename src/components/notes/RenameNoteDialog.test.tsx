// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { db } from '@/database/db'
import { notesRepository } from '@/services/storage/notesRepository'
import { RenameNoteDialog } from './RenameNoteDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.syncQueue.clear()])
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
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
const input = () => document.querySelector<HTMLInputElement>('[aria-label="Nome da anotação"]')
const submit = () => act(async () => document.querySelector('form')!.requestSubmit())

async function openFor(id: string) {
  await act(async () =>
    root.render(
      <WorkspaceProvider>
        <RenameNoteDialog />
        <Probe />
      </WorkspaceProvider>,
    ),
  )
  await waitFor(() => ws.ready && ws.notes?.length)
  await act(async () => ws.setDialog({ type: 'rename', noteId: id }))
  await waitFor(input)
}

it('shows the name without its extension, and confirming it unchanged writes nothing', async () => {
  const { id } = await notesRepository.create({ title: 'antiga.md', content: 'x', format: 'text' })
  await db.syncQueue.clear()
  const before = await notesRepository.get(id)
  await openFor(id)
  expect(input()!.value).toBe('antiga')
  expect(document.querySelector('[role=dialog]')!.textContent).not.toMatch(/\.(md|txt)/)
  await submit()
  await waitFor(() => ws.dialog === null)
  expect(await notesRepository.get(id)).toEqual(before)
  expect(await db.syncQueue.count()).toBe(0)
})

it('a new name is stored, and the format stays', async () => {
  const { id } = await notesRepository.create({ title: 'lista', content: 'x', format: 'text' })
  await openFor(id)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), 'compras')
    input()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await submit()
  await waitFor(async () => (await notesRepository.get(id))!.title === 'compras')
  expect((await notesRepository.get(id))!.format).toBe('text')
})
