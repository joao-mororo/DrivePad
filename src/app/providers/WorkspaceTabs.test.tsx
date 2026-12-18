// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { db } from '@/database/db'
import { noteUrl } from '@/features/notes/noteLink'
import { foldersRepository } from '@/services/storage/foldersRepository'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'

/**
 * Two tabs: two separate workspaces over the same database, each one told of
 * what the other writes by the live queries, as in the browser.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
type Workspace = ReturnType<typeof useWorkspace>
interface Tab {
  ws: Workspace
  root: Root
}
const tabs: Tab[] = []
function Probe({ tab }: { tab: Tab }) {
  // oxlint-disable-next-line react/immutability
  tab.ws = useWorkspace()
  return null
}
const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
/** In small steps: React only renders at the end of each `act`. */
async function settle(ms: number) {
  for (let passed = 0; passed < ms; passed += 10) await wait(10)
}
async function waitFor(check: () => unknown, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await wait(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}
async function openTab(): Promise<Tab> {
  const tab = { root: createRoot(document.body.appendChild(document.createElement('div'))) } as Tab
  tabs.push(tab)
  await act(async () =>
    tab.root.render(
      <WorkspaceProvider>
        <Probe tab={tab} />
      </WorkspaceProvider>,
    ),
  )
  await waitFor(() => tab.ws.ready && tab.ws.activeNote !== undefined, 'the tab')
  return tab
}
const open = async (tab: Tab, id: string) => {
  await act(async () => tab.ws.openNote(id))
  await waitFor(() => tab.ws.activeNote?.id === id, 'the note to open')
}
const preferences = async () => (await settingsRepository.load()).preferences
/** Every write to the settings from here on, as IndexedDB sees it. */
function countWrites() {
  const put = vi.spyOn(IDBObjectStore.prototype, 'put')
  return () => put.mock.contexts.filter((store) => (store as IDBObjectStore).name === 'settings').length
}
const create = async (title: string) => (await notesRepository.create({ title })).id

beforeEach(() => Promise.all([db.notes.clear(), db.folders.clear(), db.syncQueue.clear(), db.settings.clear()]))
afterEach(async () => {
  for (const { root } of tabs.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  history.replaceState(null, '', '/')
  vi.restoreAllMocks()
})

it('two tabs with different notes do not fight over which one was opened last', async () => {
  const [a, b] = [await create('A'), await create('B')]
  await settingsRepository.recordOpenedNote(await create('C')) // where both start
  const [one, two] = [await openTab(), await openTab()]
  await open(one, a)
  await open(two, b)
  await settle(100)
  const writes = countWrites()
  await settle(500)
  expect(writes()).toBe(0)
  expect([one.ws.activeNote?.id, two.ws.activeNote?.id]).toEqual([a, b])
  expect(await preferences()).toMatchObject({ lastOpenedNoteId: b, recentNoteIds: [b, a, expect.any(String)] })
})

it('opening at the same time settles with one write each, and the recent notes keep both', async () => {
  const [a, b] = [await create('A'), await create('B')]
  await settingsRepository.recordOpenedNote(await create('C'))
  const [one, two] = [await openTab(), await openTab()]
  await settle(100)
  const writes = countWrites()
  await act(async () => {
    one.ws.openNote(a)
    two.ws.openNote(b)
  })
  await settle(500)
  expect(writes()).toBe(2)
  const { lastOpenedNoteId, recentNoteIds } = await preferences()
  expect([...recentNoteIds.slice(0, 2)].sort()).toEqual([a, b].sort())
  expect(lastOpenedNoteId).toBe(recentNoteIds[0])
  expect([one.ws.activeNote?.id, two.ws.activeNote?.id]).toEqual([a, b])
})

it('a tab where nothing was chosen yet keeps its note when another tab opens one', async () => {
  const [a, b] = [await create('A'), await create('B')]
  await settingsRepository.updatePreferences({ lastOpenedNoteId: a })
  const [one, two] = [await openTab(), await openTab()]
  expect(one.ws.activeNote?.id).toBe(a)
  await open(two, b)
  await settle(200)
  expect(one.ws.activeNote?.id).toBe(a)
  expect((await preferences()).lastOpenedNoteId).toBe(b)
  // The next start begins with the last one opened, in whatever tab.
  expect((await openTab()).ws.activeNote?.id).toBe(b)
})

it('a note opened again is written once, and if it is already the last one, not at all', async () => {
  const [a, b] = [await create('A'), await create('B')]
  await settingsRepository.recordOpenedNote(a)
  const one = await openTab()
  await open(one, b)
  await open(one, a)
  await waitFor(async () => (await preferences()).lastOpenedNoteId === a, 'the record')
  expect((await preferences()).recentNoteIds).toEqual([a, b])
  const writes = countWrites()
  await openTab() // starts with A
  await open(one, a)
  await settle(100)
  expect(writes()).toBe(0)
})

it('when the note it started with is deleted elsewhere, a tab shows the next one', async () => {
  const [a, b] = [await create('A'), await create('B')]
  await settingsRepository.updatePreferences({ lastOpenedNoteId: a })
  const one = await openTab()
  await act(async () => void (await notesRepository.remove(a)))
  await waitFor(() => one.ws.activeNote?.id === b, 'the next note')
})

describe('the previous note', () => {
  const back = async (tab: Tab, id: string) => {
    let done = false
    await act(async () => void (done = tab.ws.openPreviousNote()))
    expect(done).toBe(true)
    await waitFor(() => tab.ws.activeNote?.id === id, 'the previous note')
  }

  it('alternates between the last two, whatever was opened before', async () => {
    const [a, b, c] = [await create('A'), await create('B'), await create('C')]
    await settingsRepository.recordOpenedNote(a)
    const tab = await openTab()
    expect(tab.ws.previousNote).toBeNull()
    expect(tab.ws.openPreviousNote()).toBe(false)
    await open(tab, b)
    for (const id of [a, b, a, b]) await back(tab, id)
    await open(tab, c)
    await open(tab, c) // again: nothing changes
    for (const id of [b, c, b]) await back(tab, id)
  })

  it('skips a deleted note and finds it again when restored; moving it changes nothing', async () => {
    const [a, b, c] = [await create('A'), await create('B'), await create('C')]
    const tab = await openTab()
    for (const id of [a, b, c]) await open(tab, id)
    await act(async () => void (await notesRepository.remove(b)))
    await waitFor(() => tab.ws.previousNote?.id === a, 'the one before it')
    await act(async () => void (await notesRepository.restore(b)))
    await waitFor(() => tab.ws.previousNote?.id === b, 'the restored one')
    const folder = await foldersRepository.create({ name: 'Pasta', parentId: null })
    await act(async () => void (await notesRepository.move(b, folder.ok ? folder.value.id : null)))
    await back(tab, b)
    await act(async () => void (await Promise.all([a, c].map((id) => notesRepository.remove(id)))))
    await waitFor(() => tab.ws.previousNote === null, 'nothing to go back to')
    expect(tab.ws.openPreviousNote()).toBe(false)
  })

  it('each tab goes back to its own, and they do not fight', async () => {
    const [a, b, c, d] = [await create('A'), await create('B'), await create('C'), await create('D')]
    const [one, two] = [await openTab(), await openTab()]
    for (const [tab, id] of [[one, a], [two, c], [one, b], [two, d]] as const) await open(tab, id)
    await back(one, a)
    await back(two, c)
    expect([one.ws.previousNote?.id, two.ws.previousNote?.id]).toEqual([b, d])
    await settle(100)
    const writes = countWrites()
    await settle(300)
    expect(writes()).toBe(0)
    expect([one.ws.activeNote?.id, two.ws.activeNote?.id]).toEqual([a, c])
  })
})

describe('a tab opened for a note', () => {
  const follow = (id: string) => history.replaceState(null, '', noteUrl(id))

  it('starts with it and shows where it is, and the other tab stays as it was', async () => {
    const parent = await foldersRepository.create({ name: 'Pasta', parentId: null })
    const parentId = parent.ok ? parent.value.id : ''
    const inside = await foldersRepository.create({ name: 'Dentro', parentId })
    const insideId = inside.ok ? inside.value.id : ''
    const [a, b] = [await create('A'), (await notesRepository.create({ title: 'B', folderId: insideId })).id]
    await settingsRepository.recordOpenedNote(a)
    const one = await openTab()
    follow(b)
    const two = await openTab()
    expect(two.ws.activeNote?.id).toBe(b)
    await waitFor(() => two.ws.folders.expanded.has(insideId) && two.ws.folders.expanded.has(parentId), 'the folders')
    await settle(100)
    expect(one.ws.activeNote?.id).toBe(a)
    expect(one.ws.folders.expanded.size).toBe(0)
    expect(await db.notes.count()).toBe(2) // no copies
    // They can be closed there like any other.
    await act(async () => two.ws.folders.setExpanded([insideId], false))
    await waitFor(() => !two.ws.folders.expanded.has(insideId), 'the folder to close')
  })

  it('the address stays while that note is open, and goes away with it, keeping the rest', async () => {
    const [a, b] = [await create('A'), await create('B')]
    history.replaceState(null, '', `/?x=1${noteUrl(a).slice(1)}`)
    const tab = await openTab()
    expect(tab.ws.activeNote?.id).toBe(a)
    expect(location.hash).toContain(a)
    await open(tab, b)
    expect(location.href).toMatch(/\/\?x=1$/)
  })

  it('when the note is not there, starts as usual', async () => {
    const [a] = [await create('A'), await create('B')]
    await settingsRepository.recordOpenedNote(a)
    follow('gone')
    const tab = await openTab()
    expect(tab.ws.activeNote?.id).toBe(a)
    expect(location.hash).toBe('')
  })
})
