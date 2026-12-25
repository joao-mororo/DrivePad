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
const nameOf = (el: HTMLElement) => el.getAttribute('aria-label')?.replace(/^Pasta (.*), .*$/, '$1') ?? el.querySelector('span[title]')!.textContent!
/** The list itself: its empty area is the root. */
const rootArea = () => document.querySelector('nav ul ~ [data-drop-folder=""]')!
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
  const fire = async (el: Element, name: string, at: { clientX?: number; clientY?: number } = {}) => {
    const event = Object.assign(new Event(name, { bubbles: true, cancelable: true }), { dataTransfer, relatedTarget: null, ...at })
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
    expect(document.querySelector('nav')!.textContent).not.toContain('Raiz')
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
    await settingsRepository.setTreeIndicator('showTreeArrows', true)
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

  it('each level moves the whole row, the same for folders and notes, up to a limit', async () => {
    const ids: string[] = []
    for (let i = 1; i <= 10; i++) {
      ids.push(await folder(`P${i}`, ids.at(-1) ?? null))
      await noteIn(`n${i}`, ids.at(-1))
    }
    await noteIn('solta')
    await settingsRepository.setFoldersExpanded(ids, true)
    await render()
    await waitFor(() => rows().includes('n10'), 'everything open')
    const left = (name: string) => parseInt(row(name).style.paddingLeft)
    const levels = (prefix: string) => ids.map((_, i) => left(`${prefix}${i + 1}`))
    const steps = [0, 14, 28, 42, 56, 62, 68, 74, 80, 80]
    expect(levels('P')).toEqual(steps.map((s) => 6 + s))
    // Siblings start together, with nothing set aside for arrows that are not there.
    const siblings = (arrow: number) => {
      expect(left('solta')).toBe(left('P1') + arrow)
      expect(levels('n').slice(0, -1)).toEqual(levels('P').slice(1).map((p) => p + arrow))
    }
    siblings(0)
    // With arrows, notes line up with what comes after the arrow (20px and the gap).
    await act(async () => void (await settingsRepository.setTreeIndicator('showTreeArrows', true)))
    await waitFor(() => row('P1').querySelector('.lucide-chevron-right'), 'the arrows')
    siblings(26)
    expect(levels('P')).toEqual(steps.map((s) => 6 + s))
    // The title never moves on its own.
    expect(rowEls().every((r) => !r.querySelector<HTMLElement>('[title]')!.getAttribute('style'))).toBe(true)
    expect(row('n2').querySelector('[title]')!.getAttribute('title')).toBe('P1 / P2 / n2')
  })

  it('each note has one file icon, and keeps its own state icon', async () => {
    await noteIn('uma')
    await db.notes.toCollection().modify({ syncStatus: 'conflict' })
    await render()
    expect(row('uma').querySelectorAll('svg.lucide-file-text')).toHaveLength(1)
    expect(row('uma').querySelectorAll('svg')).toHaveLength(2)
    expect(row('uma').textContent).toBe('umaConflito de sincronização')
  })

  it('extensions are hidden, except where two notes of a folder would look the same', async () => {
    const a = await folder('A')
    const legacy = await notesRepository.create({ title: 'antiga.md', content: 'x', format: 'text' })
    const before = await notesRepository.get(legacy.id)
    const fromDrive = { title: 'lista', content: '', accountId: null }
    const one = await notesRepository.create(fromDrive)
    const two = await notesRepository.create(fromDrive)
    await db.notes.update(one.id, { title: 'lista', format: 'text', remoteName: 'lista.txt' })
    await db.notes.update(two.id, { title: 'lista', format: 'markdown', remoteName: 'lista.md' })
    await render()
    expect(rows().sort()).toEqual(['A', 'antiga', 'lista.md', 'lista.txt'])
    await act(async () => ws.setDialog({ type: 'quick-open' }))
    const options = () => [...document.querySelectorAll('[role=option]')].map((o) => o.querySelector('span')!.textContent!).sort()
    await waitFor(() => options().length === 3, 'the search')
    expect(options()).toEqual(['antiga', 'lista.md', 'lista.txt'])
    await act(async () => ws.setDialog(null))
    await act(async () => void (await notesRepository.move(one.id, a)))
    await waitFor(() => rows().includes('lista'), 'the names to be clear again')
    expect(await notesRepository.get(legacy.id)).toEqual(before)
    expect(await notesRepository.get(two.id)).toMatchObject({ title: 'lista', remoteName: 'lista.md' })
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

describe.each([
  ['icons', true, false],
  ['icons and arrows', true, true],
  ['arrows', false, true],
])('showing %s', (_, icons, arrows) => {
  const has = (name: string, icon: string) => row(name).querySelector(`svg.lucide-${icon}`) !== null

  it('draws only that, changes without reloading, and everything works the same', async () => {
    const a = await folder('A')
    await folder('Vazia')
    const id = await noteIn('n')
    await render()
    await act(async () => {
      // Through the state with both, the way that is always allowed.
      for (const key of ['showTreeIcons', 'showTreeArrows'] as const) await settingsRepository.setTreeIndicator(key, true)
      await settingsRepository.setTreeIndicator('showTreeIcons', icons)
      await settingsRepository.setTreeIndicator('showTreeArrows', arrows)
    })
    await waitFor(() => has('A', 'chevron-right') === arrows && has('n', 'file-text') === icons, 'the new look')
    expect([has('A', 'folder'), has('Vazia', 'folder'), has('n', 'chevron-right')]).toEqual([icons, icons, false])
    expect(row('Vazia').querySelectorAll('svg')).toHaveLength(Number(icons) + Number(arrows))
    await click(row('A'))
    await waitFor(() => isOpen('A'), 'it to open')
    expect(has('A', 'folder-open')).toBe(icons)
    await press(row('A'), 'ArrowLeft')
    await waitFor(() => !isOpen('A'), 'it to close')
    expect(await dragTo(row('n'), row('A'))).toEqual({ accepted: true, status: 'Mover para A' })
    await waitFor(async () => (await notesRepository.get(id))!.folderId === a, 'the move')
  })

  it('a closed folder shows that the open note is in it', async () => {
    await settingsRepository.setTreeIndicator('showTreeArrows', true)
    await settingsRepository.setTreeIndicator('showTreeIcons', icons)
    await settingsRepository.setTreeIndicator('showTreeArrows', arrows)
    const id = await noteIn('dentro', await folder('A'))
    await folder('B')
    await render()
    await act(async () => ws.openNote(id))
    await waitFor(() => isOpen('A'), 'it to open')
    await click(row('A'))
    await waitFor(() => !isOpen('A'), 'it to close')
    expect(row('A').querySelectorAll('.text-primary')).toHaveLength(1)
    expect(row('A').querySelector('.text-primary')!.tagName).toBe(icons ? 'svg' : 'SPAN')
    expect(row('B').querySelector('.text-primary')).toBeNull()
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
      'Baixar como ZIP',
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

  it('deleting says that a folder already in Drive stays there, and why; a local one does not mention it', async () => {
    const a = await folder('A')
    await folder('B')
    await db.folders.update(await folder('Sub', a), { driveFolderId: 'f1' })
    await render()
    await act(async () => ws.setDialog({ type: 'folder-delete', folderId: a }))
    await waitFor(() => dialogText(), 'the confirmation')
    expect(dialogText()).toContain('No Google Drive, a pasta não será excluída.')
    expect(dialogText()).toContain('só enxerga os arquivos que ele mesmo criou')
    await act(async () => ws.setDialog({ type: 'folder-delete', folderId: ws.folders.list.find((f) => f.name === 'B')!.id }))
    await waitFor(() => dialogText().includes('“B”'), 'the other one')
    expect(dialogText()).not.toContain('Google Drive')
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
    await dragTo(row('n'), rootArea())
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
    expect((await dragTo(row('A'), rootArea())).accepted).toBe(false)
    expect((await foldersRepository.get(a))!.parentId).toBeNull()
    expect((await foldersRepository.get(b))!.parentId).toBe(a)
    expect(await dragTo(row('B'), rootArea())).toEqual({ accepted: true, status: 'Mover para a raiz' })
    await waitFor(async () => (await foldersRepository.get(b))!.parentId === null, 'B in the root')
  })

  it('the line at the bottom also takes things to the root, and shows up only while dragging', async () => {
    const a = await folder('A')
    const id = await noteIn('n', a)
    await settingsRepository.setFoldersExpanded([a], true)
    await render()
    await waitFor(() => rows().includes('n'), 'open')
    const line = () => document.querySelector('nav [role=status]')
    expect(line()).toBeNull()
    const { fire } = dragEvents()
    await fire(row('A'), 'dragstart')
    expect(line()!.textContent).toBe('Solte em uma pasta') // already in the root
    await fire(row('A'), 'dragend')
    await fire(row('n'), 'dragstart')
    expect(line()!.textContent).toBe('Solte em uma pasta, ou aqui para a raiz')
    expect(document.documentElement.hasAttribute('data-dragging-item')).toBe(true)
    expect(await fire(line()!, 'dragover')).toBe(true)
    await fire(line()!, 'drop')
    await waitFor(async () => (await notesRepository.get(id))!.folderId === null, 'the note in the root')
    expect(line()).toBeNull()
    expect(document.documentElement.hasAttribute('data-dragging-item')).toBe(false)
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

  it('the gaps between rows and the edges of the list are nowhere: a slip does not move anything', async () => {
    const a = await folder('A')
    const id = await noteIn('n', a)
    await settingsRepository.setFoldersExpanded([a], true)
    await render()
    await waitFor(() => rows().includes('n'), 'open')
    const list = document.querySelector('nav ul')!
    for (const place of [list, list.parentElement!]) expect(await dragTo(row('n'), place)).toMatchObject({ accepted: false })
    // Coming from a valid place, the highlight does not stay behind.
    const { fire } = dragEvents()
    await fire(row('n'), 'dragstart')
    await fire(rootArea(), 'dragover')
    expect(document.querySelector('nav [role=status]')!.textContent).toBe('Mover para a raiz')
    expect(await fire(list, 'dragover')).toBe(false)
    expect(document.querySelector('nav [role=status]')!.textContent).not.toContain('Mover')
    await fire(row('n'), 'dragend')
    expect((await notesRepository.get(id))!.folderId).toBe(a)
  })

  it('the strip that appears under the pointer does not count until the pointer moves away', async () => {
    const a = await folder('A')
    const id = await noteIn('n', a)
    await settingsRepository.setFoldersExpanded([a], true)
    await render()
    await waitFor(() => rows().includes('n'), 'open')
    const { fire } = dragEvents()
    const at = (clientY: number) => ({ clientX: 50, clientY })
    await fire(row('n'), 'dragstart', at(400))
    const strip = document.querySelector('nav [role=status]')!
    expect(await fire(strip, 'dragover', at(410))).toBe(false)
    await fire(strip, 'drop', at(410))
    expect((await notesRepository.get(id))!.folderId).toBe(a)
    await fire(row('n'), 'dragstart', at(400))
    expect(await fire(document.querySelector('nav [role=status]')!, 'dragover', at(430))).toBe(true)
  })

  it('cancelling closes the folders that were opened by hovering, and only those', async () => {
    const a = await folder('A')
    const b = await folder('B')
    await noteIn('dentro', a)
    await noteIn('n')
    await settingsRepository.setFoldersExpanded([b], true)
    await render()
    const { fire } = dragEvents()
    await fire(row('n'), 'dragstart')
    await fire(row('A'), 'dragover')
    await waitFor(() => isOpen('A'), 'A to open by itself')
    await fire(row('n'), 'dragend')
    await waitFor(() => !isOpen('A'), 'A to close again')
    expect(isOpen('B')).toBe(true)
    // With a drop inside, it stays open: that is where the note went.
    await fire(row('n'), 'dragstart')
    await fire(row('A'), 'dragover')
    await waitFor(() => isOpen('A'), 'A to open by itself')
    await fire(row('A'), 'drop')
    await waitFor(() => ws.notes!.every((n) => n.folderId === a), 'the move')
    expect(isOpen('A')).toBe(true)
  })

  it('one drop is one move, even if the browser repeats the event', async () => {
    const a = await folder('A')
    const id = await noteIn('n', a)
    await settingsRepository.setFoldersExpanded([a], true)
    await render()
    await waitFor(() => rows().includes('n'), 'open')
    const version = (await notesRepository.get(id))!.localVersion
    const { fire } = dragEvents()
    const source = row('n')
    await fire(source, 'dragstart')
    await fire(rootArea(), 'dragover')
    await fire(rootArea(), 'drop')
    await fire(rootArea(), 'drop')
    await fire(source, 'dragend')
    await waitFor(async () => (await notesRepository.get(id))!.folderId === null, 'the move')
    expect((await notesRepository.get(id))!.localVersion).toBe(version + 1)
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
