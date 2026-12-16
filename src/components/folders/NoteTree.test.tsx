// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useWorkspace, WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { Sidebar } from '@/components/layout/Sidebar'
import { QuickOpenDialog } from '@/components/notes/QuickOpenDialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { db } from '@/database/db'
import { foldersRepository } from '@/services/storage/foldersRepository'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { FolderDialogs } from './FolderDialogs'
import { MoveDialog } from './MoveDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let ws: ReturnType<typeof useWorkspace>
function Probe() {
  // oxlint-disable-next-line react/globals
  ws = useWorkspace()
  return null
}

beforeEach(async () => {
  await Promise.all([db.notes.clear(), db.folders.clear(), db.syncQueue.clear(), db.settings.clear(), db.noteRevisions.clear()])
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

async function waitFor(check: () => unknown, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))
  }
  throw new Error(`timed out waiting for ${what}\n${rows().join('\n')}`)
}
const folder = async (name: string, parentId: string | null = null) => {
  const made = await foldersRepository.create({ name, parentId })
  if (!made.ok) throw new Error(made.error)
  return made.value.id
}
const noteIn = async (title: string, folderId: string | null = null) => {
  const { id } = await notesRepository.create({ title, content: `texto de ${title}` })
  if (folderId) await notesRepository.move(id, folderId)
  return id
}
const rowEls = () => [...document.querySelectorAll<HTMLElement>('nav [data-row]')]
const nameOf = (el: HTMLElement) => el.getAttribute('aria-label')?.replace(/^Pasta (.*), .*$/, '$1') ?? el.querySelector('span')!.textContent!
const rootRow = () => document.querySelector('nav [data-root]')!
const isOpen = (name: string) => row(name).getAttribute('aria-expanded') === 'true'
const press = (el: Element, key: string) => act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
const rightClick = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
const isOpenBehindMenu = () => document.querySelector('nav [aria-label^="Pasta A"]')!.getAttribute('aria-expanded')
const menuItem = (name: string) => [...document.querySelectorAll('[role=menuitem]')].find((m) => m.textContent!.trim() === name)!
const rows = () => rowEls().map(nameOf)
const row = (name: string) => {
  const el = rowEls().find((r) => nameOf(r) === name)
  if (!el) throw new Error(`no row "${name}" in ${rows().join(', ')}`)
  return el
}
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const buttonNamed = (name: string) => [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)!
const dialogText = () => document.querySelector('[role=dialog]')?.textContent ?? ''
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const submit = () => act(async () => document.querySelector('form')!.requestSubmit())

async function render() {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root.render(
      <TooltipProvider>
        <WorkspaceProvider>
          <Sidebar />
          <FolderDialogs />
          <MoveDialog />
          <QuickOpenDialog />
          <Probe />
        </WorkspaceProvider>
      </TooltipProvider>,
    ),
  )
  const folders = await db.folders.count()
  await waitFor(() => ws.ready && ws.activeNote !== undefined && (folders === 0 || ws.folders.list.length > 0), 'the workspace')
}

/** jsdom has no drag events: what the browser would send, with a shared DataTransfer. */
function dragEvents() {
  const data = new Map<string, string>()
  const dataTransfer = { setData: (t: string, v: string) => data.set(t, v), getData: (t: string) => data.get(t) ?? '', effectAllowed: '', dropEffect: '' }
  const fire = async (el: Element, name: string) => {
    const event = Object.assign(new Event(name, { bubbles: true, cancelable: true }), { dataTransfer, relatedTarget: null })
    await act(async () => void el.dispatchEvent(event))
    return event.defaultPrevented
  }
  return { fire, data }
}
/** Drops only if the hovered place accepted, like a browser. */
async function dragTo(from: Element, to: Element) {
  const { fire } = dragEvents()
  await fire(from, 'dragstart')
  const accepted = await fire(to, 'dragover')
  const status = document.querySelector('nav [role=status]')?.textContent
  if (accepted) await fire(to, 'drop')
  await fire(from, 'dragend')
  return { accepted, status }
}

describe('tree', () => {
  it('without folders, it is the same simple list as before', async () => {
    await noteIn('uma')
    await render()
    expect(rows()).toEqual(['uma'])
    expect(row('uma').draggable).toBe(false)
  })

  it('folders start closed, open with a click, and stay open the next time', async () => {
    const a = await folder('Estudos')
    await noteIn('Gênesis', await folder('Bíblia', a))
    await noteIn('solta')
    await render()
    expect(rows()).toEqual(['Estudos', 'solta'])
    expect(rootRow().textContent).toBe('Raiz')
    await click(row('Estudos'))
    await waitFor(() => rows().includes('Bíblia'), 'the folder to open')
    expect(row('Estudos').getAttribute('aria-expanded')).toBe('true')
    await act(async () => root.unmount())
    await render()
    await waitFor(() => rows().includes('Bíblia'), 'the folder to be still open')
  })

  it('a click anywhere on the row opens and closes it, at the first click, arrow included', async () => {
    await folder('A')
    await noteIn('n')
    await render()
    for (const target of [() => row('A'), () => row('A').querySelector('svg')!.parentElement!, () => row('A').querySelector('[title=A]')!]) {
      await click(target())
      await waitFor(() => isOpen('A'), 'it to open')
      await click(target())
      await waitFor(() => !isOpen('A'), 'it to close')
    }
  })

  it('a folder is never shown as selected, and the open note stays the same', async () => {
    const a = await folder('A')
    const id = await noteIn('dentro', a)
    await render()
    await act(async () => ws.openNote(id))
    await waitFor(() => isOpen('A') && rows().includes('dentro'), 'the note')
    const before = row('A').className
    await click(row('A'))
    await waitFor(() => !isOpen('A'), 'it to close')
    expect(row('A').hasAttribute('aria-current')).toBe(false)
    expect(row('A').className).toBe(before)
    expect(ws.activeNote!.id).toBe(id)
    await click(row('A'))
    await waitFor(() => rows().includes('dentro'), 'it to open')
    expect(row('dentro').getAttribute('aria-current')).toBe('true')
  })

  it('the keyboard opens and closes: Enter, Space and the arrows', async () => {
    await folder('A')
    await render()
    for (const [open, close] of [['Enter', 'Enter'], [' ', ' '], ['ArrowRight', 'ArrowLeft']]) {
      await press(row('A'), open)
      await waitFor(() => isOpen('A'), 'it to open')
      await press(row('A'), close)
      await waitFor(() => !isOpen('A'), 'it to close')
    }
    expect(row('A').tabIndex).toBe(0)
  })

  it('the global button creates in the root, even after using a folder', async () => {
    await folder('A')
    await render()
    await click(row('A'))
    await waitFor(() => isOpen('A'), 'it to open')
    await click(buttonNamed('Nova anotação'))
    await waitFor(() => ws.activeNote, 'the note')
    expect(ws.activeNote!.folderId).toBeNull()
  })

  it('notes show only the title, with the rest of the interface untouched', async () => {
    await noteIn('uma')
    await render()
    expect(row('uma').textContent).toBe('uma')
    expect(row('uma').querySelector('time')).toBeNull()
    expect(row('uma').className).toContain('h-8')
  })

  it('opening a note from the search opens the folders where it is', async () => {
    const id = await noteIn('Gênesis', await folder('Bíblia', await folder('Estudos')))
    await noteIn('solta')
    await render()
    expect(rows()).not.toContain('Gênesis')
    await act(async () => ws.openNote(id))
    await waitFor(() => rows().includes('Gênesis'), 'the note to show')
  })

  it('saving the text of a note does not touch the list', async () => {
    const a = await folder('A')
    const id = await noteIn('uma')
    await noteIn('outra')
    await render()
    await act(() => settingsRepository.setFoldersExpanded([a], true))
    await waitFor(() => row('A').getAttribute('aria-expanded') === 'true', 'open')
    const changed = new Set<string>()
    const observer = new MutationObserver((records) =>
      records.forEach((r) => changed.add((r.target as Node).parentElement?.closest('li')?.textContent ?? '?')),
    )
    observer.observe(document.querySelector('nav')!, { subtree: true, characterData: true, attributes: true })
    await act(async () => void (await notesRepository.updateContent(id, 'mudou')))
    await waitFor(() => ws.notes!.some((n) => n.content === 'mudou'), 'the new text')
    observer.disconnect()
    expect([...changed]).toEqual([])
  })
})

describe('folder menu', () => {
  it('the right button opens the menu and does not open or close the folder', async () => {
    await folder('A')
    await render()
    await rightClick(row('A'))
    await waitFor(() => menuItem('Novo arquivo'), 'the menu')
    expect([...document.querySelectorAll('[role=menuitem]')].map((m) => m.textContent!.trim())).toEqual([
      'Novo arquivo',
      'Nova subpasta',
      'Renomear F2',
      'Mover para…',
      'Excluir Del',
    ])
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))
    expect(isOpenBehindMenu()).toBe('false')
  })

  it.each([
    ['a folder', ['A']],
    ['a subfolder', ['A', 'B']],
  ])('"Novo arquivo" creates in %s, opens the note and keeps the folder open', async (_, path) => {
    const ids: string[] = []
    for (const name of path) ids.push(await folder(name, ids.at(-1) ?? null))
    await settingsRepository.setFoldersExpanded(ids.slice(0, -1), true)
    await render()
    const name = path.at(-1)!
    await waitFor(() => rows().includes(name), 'the row')
    await rightClick(row(name))
    await waitFor(() => menuItem('Novo arquivo'), 'the menu')
    await click(menuItem('Novo arquivo'))
    await waitFor(() => ws.activeNote && isOpen(name) && rows().includes(ws.activeNote.title), 'the note')
    expect(await notesRepository.get(ws.activeNote!.id)).toMatchObject({ folderId: ids.at(-1), content: '' })
    expect(await db.notes.count()).toBe(1)
    expect(row(ws.activeNote!.title).getAttribute('aria-current')).toBe('true')
  })
})

describe('folder dialogs', () => {
  it('"Nova subpasta" creates in that folder, and refuses empty and repeated names', async () => {
    const a = await folder('A')
    await folder('Sub', a)
    await render()
    await rightClick(row('A'))
    await waitFor(() => menuItem('Nova subpasta'), 'the menu')
    await click(menuItem('Nova subpasta'))
    await waitFor(() => dialogText().includes('Será criada em: A'), 'the dialog')
    const input = () => document.querySelector<HTMLInputElement>('[aria-label="Nome da pasta"]')!
    await submit()
    await waitFor(() => document.querySelector('[role=alert]'), 'the empty-name error')
    await type(input(), ' sub ')
    await submit()
    await waitFor(() => dialogText().includes('Já existe uma pasta'), 'the duplicate error')
    await type(input(), '  Nova  ')
    await submit()
    await waitFor(() => rows().includes('Nova'), 'the folder')
    expect((await foldersRepository.listActive()).find((f) => f.name === 'Nova')!.parentId).toBe(a)
  })

  it('deleting explains what happens, and the notes go to the root', async () => {
    const a = await folder('A')
    const inside = [await noteIn('1', a), await noteIn('2', await folder('B', a))]
    await render()
    await act(async () => void row('A').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })))
    await waitFor(() => dialogText(), 'the confirmation')
    expect(dialogText()).toContain(
      'Esta pasta contém 2 anotações e 1 subpasta. Ao excluí-la, todas as anotações serão movidas para a raiz. Nenhum conteúdo será apagado.',
    )
    expect(await foldersRepository.listActive()).toHaveLength(2)
    await click(buttonNamed('Excluir pasta'))
    await waitFor(() => ws.folders.list.length === 0, 'the deletion')
    for (const id of inside) expect(await notesRepository.get(id)).toMatchObject({ folderId: null, deletedAt: null })
    expect(rows().sort()).toEqual(['1', '2'])
  })

  it('"Mover para…" shows the hierarchy, with the impossible places disabled', async () => {
    const a = await folder('A')
    const b = await folder('B', a)
    const c = await folder('C')
    await render()
    await act(async () => ws.setDialog({ type: 'move', item: { type: 'folder', id: a } }))
    await waitFor(() => document.querySelector('[role=radiogroup]'), 'the picker')
    const radio = (value: string) => document.querySelector<HTMLInputElement>(`input[type=radio][value="${value}"]`)!
    expect([radio(''), radio(a), radio(b), radio(c)].map((r) => r.disabled)).toEqual([true, true, true, false])
    expect(buttonNamed('Mover').disabled).toBe(true)
    await click(radio(c))
    await submit()
    await waitFor(() => ws.folders.map.get(a)?.parentId === c, 'the move')
  })
})

describe('drag and drop', () => {
  it('moves a note to a folder, and back to the root', async () => {
    const a = await folder('A')
    const id = await noteIn('n')
    await render()
    expect(await dragTo(row('n'), row('A'))).toEqual({ accepted: true, status: 'Mover para A' })
    await waitFor(() => !rows().includes('n'), 'the note to leave')
    expect((await notesRepository.get(id))!.folderId).toBe(a)
    await act(() => settingsRepository.setFoldersExpanded([a], true))
    await waitFor(() => rows().includes('n'), 'the folder to open')
    await dragTo(row('n'), rootRow().parentElement!) // the empty area counts as the root
    await waitFor(async () => (await notesRepository.get(id))!.folderId === null, 'the note in the root')
  })

  it('refuses a folder inside itself or a descendant, and says why', async () => {
    const a = await folder('A')
    const b = await folder('B', a)
    await settingsRepository.setFoldersExpanded([a], true)
    await render()
    await waitFor(() => rows().includes('B'), 'open')
    expect(await dragTo(row('A'), row('B'))).toEqual({ accepted: false, status: 'Uma pasta não pode ir para dentro de uma subpasta dela.' })
    expect((await dragTo(row('A'), row('A'))).accepted).toBe(false)
    expect((await dragTo(row('A'), rootRow().parentElement!)).accepted).toBe(false)
    expect((await foldersRepository.get(a))!.parentId).toBeNull()
    expect((await foldersRepository.get(b))!.parentId).toBe(a)
    expect(await dragTo(row('B'), rootRow().parentElement!)).toMatchObject({ accepted: true })
    await waitFor(async () => (await foldersRepository.get(b))!.parentId === null, 'B in the root')
  })

  it('hovering a closed folder opens it without moving anything, and leaving cancels', async () => {
    const a = await folder('A')
    const id = await noteIn('n')
    await noteIn('dentro', a)
    await render()
    const { fire, data } = dragEvents()
    await fire(row('n'), 'dragstart')
    expect([...data.keys()]).toEqual(['application/x-drivepad-item'])
    await fire(row('A'), 'dragover')
    await waitFor(() => rows().includes('dentro'), 'the folder to open by itself')
    await fire(row('n'), 'dragend')
    expect((await notesRepository.get(id))!.folderId).toBeNull()
    expect(document.querySelector('nav [role=status]')).toBeNull()
  })

  it('something dragged from outside the app is ignored', async () => {
    await folder('A')
    await render()
    const { fire } = dragEvents()
    expect(await fire(row('A'), 'dragover')).toBe(false)
  })
})

it('the search covers every folder, shows where each note is, and can be restricted', async () => {
  const a = await folder('Estudos')
  const genesis = await noteIn('Gênesis', await folder('Bíblia', a))
  await noteIn('Compras')
  await render()
  await act(async () => ws.openNote(genesis))
  await waitFor(() => ws.activeNote?.id === genesis, 'the note to open')
  await act(async () => ws.setDialog({ type: 'quick-open' }))
  const options = () => [...document.querySelectorAll('[role=option]')].map((o) => o.textContent!)
  await waitFor(() => options().length === 2, 'both notes')
  expect(options().find((o) => o.includes('Gênesis'))).toContain('Estudos / Bíblia')
  expect(options().find((o) => o.includes('Compras'))).toContain('Raiz')
  await click(document.querySelector('[role=dialog] input[type=checkbox]')!)
  expect(options()).toHaveLength(1)
})
