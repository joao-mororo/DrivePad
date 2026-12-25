import { useCallback, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useTheme } from '@/app/providers/ThemeProvider'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { DeleteNoteStep, MoveNoteStep, NoteActionsStep } from '@/components/command-palette/NoteSteps'
import { PaletteHints, PaletteList } from '@/components/command-palette/PaletteList'
import { RenameForm } from '@/components/notes/RenameNoteDialog'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useGoogleAccount } from '@/features/authentication/useGoogleAccount'
import { filePicker } from '@/components/files/useFileOpening'
import { COMMANDS, isNoteCommand, type AppCommand, type CommandContext, type NoteAction } from '@/features/command-palette/commands'
import { createPaletteSearch, EMPTY_LIST, parseQuery, type PaletteItem, type PaletteSearch, type SearchMode } from '@/features/command-palette/paletteSections'
import { displayTitle } from '@/features/notes/displayName'
import { useSettings } from '@/features/settings/useSettings'
import { reportStorageError } from '@/lib/reportStorageError'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { syncScheduler } from '@/services/sync'
import type { Preferences } from '@/types/settings'

/** After the search itself, always about one note. */
interface Step {
  type: 'actions' | 'rename' | 'move' | 'delete'
  noteId: string
}
const NO_STEPS: Step[] = []

/** Search and commands in one place (Ctrl+K). Opened and closed by `dialog`, like every other window. */
export function CommandPalette() {
  const { dialog, setDialog, editorRef, isMobile, notes } = useWorkspace()
  const open = dialog?.type === 'command-palette'
  // Read here, where it is always loaded: the recent notes are there from the first moment.
  const { preferences } = useSettings().settings
  // Lives here so that what was prepared for a search is still there the next time.
  const [search] = useState(createPaletteSearch)
  const [steps, setSteps] = useState(NO_STEPS)
  const step = steps.at(-1)
  // Closed, or the note is gone (deleted in another tab, or by a sync): back to the beginning.
  if (step && (!open || !notes?.some((n) => n.id === step.noteId))) setSteps(NO_STEPS)
  /** What had the focus before. */
  const previous = useRef<{ element: Element | null; inEditor: boolean }>({ element: null, inEditor: false })
  const hasOwnTitle = step?.type === 'rename' || step?.type === 'delete'

  return (
    <Dialog open={open} onOpenChange={(o) => !o && setDialog(null)}>
      <DialogContent
        showCloseButton={false}
        className="top-[max(0.75rem,env(safe-area-inset-top))] translate-y-0 gap-0 overflow-hidden p-0 sm:top-[15%] sm:max-w-xl"
        onEscapeKeyDown={(e) => {
          if (steps.length === 0) return
          e.preventDefault()
          setSteps(steps.slice(0, -1))
        }}
        onOpenAutoFocus={() => {
          const element = document.activeElement
          previous.current = { element, inEditor: editorRef.current?.surface?.contains(element) ?? false }
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          // Whatever was chosen may have taken the focus already: the editor, or another window.
          if (document.activeElement && document.activeElement !== document.body) return
          const { element, inEditor } = previous.current
          if (element instanceof HTMLElement && element.isConnected && element !== document.body) element.focus()
          // The editor may have been replaced (other mode), or the palette opened from a menu that is gone.
          else if (inEditor || !isMobile) editorRef.current?.surface?.focus()
        }}
      >
        {!hasOwnTitle && (
          <>
            <DialogTitle className="sr-only">Paleta de comandos</DialogTitle>
            <DialogDescription className="sr-only">
              Pesquise anotações, pastas e ações. Use as setas para escolher, Enter para abrir e Tab para ver as ações de uma anotação.
            </DialogDescription>
          </>
        )}
        {open && <Palette search={search} preferences={preferences} steps={steps} setSteps={setSteps} />}
      </DialogContent>
    </Dialog>
  )
}

/** True if it was stored. */
async function stored(write: Promise<void>): Promise<boolean> {
  try {
    await write
    return true
  } catch (error) {
    reportStorageError('Não foi possível guardar a preferência.', error)
    return false
  }
}

async function syncNow(): Promise<boolean> {
  const before = syncScheduler.getState().lastResult
  await syncScheduler.syncNow()
  const result = syncScheduler.getState().lastResult
  if (result !== before && result?.status === 'ok') {
    toast.success('Sincronização concluída.')
    return true
  }
  toast.error('Não foi possível sincronizar agora.', {
    description: `${(result !== before && result?.message) || 'A conexão com o Google não respondeu.'} Tudo continua salvo neste dispositivo.`,
  })
  return false
}

function useCommandContext({ editorMode }: Preferences): CommandContext {
  const { createNote, previousNote, openPreviousNote, setDialog } = useWorkspace()
  const { resolved } = useTheme()
  const { state: account } = useGoogleAccount()
  return {
    createNote: () => createNote(),
    openFile: async () => {
      filePicker.open()
      return true
    },
    hasPreviousNote: previousNote !== null,
    openPreviousNote: async () => openPreviousNote(),
    createFolder: () => new Promise((resolve) => setDialog({ type: 'folder-create', parentId: null, onCreated: () => resolve(true) })),
    openSettings: async () => {
      setDialog({ type: 'settings' })
      return true
    },
    theme: resolved,
    setTheme: (theme) => stored(settingsRepository.setTheme(theme)),
    editorMode,
    setEditorMode: (mode) => stored(settingsRepository.updatePreferences({ editorMode: mode })),
    canSync: account.status === 'connected',
    syncNow,
  }
}

/** The sidebar may still be opening, and so may the folders on the way. */
function focusFolderRow(id: string, attempts = 60) {
  const row = document.querySelector<HTMLElement>(`[data-drag="folder:${CSS.escape(id)}"]`)
  if (row) {
    row.focus()
    row.scrollIntoView({ block: 'nearest' })
  } else if (attempts > 0) requestAnimationFrame(() => focusFolderRow(id, attempts - 1))
}

const BADGES: Partial<Record<SearchMode, string>> = { commands: 'Comandos', notes: 'Anotações', folders: 'Pastas' }
const searched = (query: string) => parseQuery(query).text

function record(id: string, done: boolean) {
  if (done) settingsRepository.recordRecentCommand(id).catch((error) => console.error('Saving recent commands failed', error))
}

interface PaletteProps {
  search: PaletteSearch
  preferences: Preferences
  steps: Step[]
  setSteps(steps: Step[]): void
}

function Palette({ search, preferences, steps, setSteps }: PaletteProps) {
  const ws = useWorkspace()
  const { notes, nameOf, folders, previousNote, openNote, setDialog, setSidebarOpen } = ws
  const activeNote = ws.activeNote ?? null
  const { recentNoteIds, recentCommandIds } = preferences
  const context = useCommandContext(preferences)
  const { canSync, hasPreviousNote } = context

  // Kept while in the steps of a note: going back finds the search as it was.
  const [list, setList] = useState(EMPTY_LIST)
  const [moved, setMoved] = useState(false)
  if (steps.length > 0 && !moved) setMoved(true)
  const build = useCallback(
    (query: string) =>
      search.sections(query, {
        notes: notes ?? [],
        folders: folders.map,
        commands: COMMANDS.filter((c) => (isNoteCommand(c) ? activeNote !== null : (c.available?.({ canSync, hasPreviousNote }) ?? true))),
        recentIds: recentNoteIds,
        recentCommandIds,
        activeNote,
        previousNote,
        nameOf,
      }),
    [search, notes, folders.map, activeNote, previousNote, canSync, hasPreviousNote, recentNoteIds, recentCommandIds, nameOf],
  )
  const { mode } = useMemo(() => parseQuery(list.query), [list.query])

  const step = steps.at(-1)
  const note = step && notes?.find((n) => n.id === step.noteId)
  const back = () => setSteps(steps.slice(0, -1))

  const startNoteAction = (action: NoteAction, noteId: string) => {
    if (action === 'open') {
      setDialog(null)
      openNote(noteId)
    } else if (action === 'new-tab') {
      setDialog(null)
      ws.openNoteInNewTab(noteId)
      record('note.new-tab', true)
    } else if (action === 'duplicate') {
      setDialog(null)
      void ws.duplicateNote(noteId).then((copy) => {
        if (copy) toast.success(`Cópia criada: “${displayTitle(copy.title)}”.`)
        record('note.duplicate', copy !== null)
      })
    } else setSteps([...steps, { type: action, noteId }])
  }

  const runCommand = (command: AppCommand) => {
    if (isNoteCommand(command)) {
      if (activeNote) startNoteAction(command.noteAction, activeNote.id)
      return
    }
    setDialog(null)
    void command.run(context).then((done) => record(command.id, done))
  }

  const choose = (item: PaletteItem) => {
    if (item.type === 'command') return runCommand(item.command)
    if (item.type === 'destination') return
    setDialog(null)
    if (item.type === 'note') return openNote(item.note.id)
    setSidebarOpen(true)
    folders.reveal(item.folder.id)
    // Only after the palette lets go of the focus.
    requestAnimationFrame(() => focusFolderRow(item.folder.id))
  }

  if (step && note) {
    switch (step.type) {
      case 'actions':
        return <NoteActionsStep note={note} onBack={back} onAction={(action) => startNoteAction(action, note.id)} />
      case 'rename':
        return (
          <div className="p-4">
            <RenameForm
              noteId={note.id}
              name={displayTitle(note.title)}
              rename={ws.renameNote}
              onDone={(title) => {
                if (title === null) return back()
                setDialog(null)
                toast.success(`Anotação renomeada para “${displayTitle(title)}”.`)
                record('note.rename', true)
              }}
            />
          </div>
        )
      case 'move':
        return (
          <MoveNoteStep
            note={note}
            onBack={back}
            onMove={(folderId) => {
              setDialog(null)
              void folders.move({ type: 'note', id: note.id }, folderId).then((done) => record('note.move', done))
            }}
          />
        )
      case 'delete':
        return (
          <DeleteNoteStep
            note={note}
            onCancel={back}
            onConfirm={() => {
              setDialog(null)
              void ws.deleteNote(note.id).then((done) => record('note.delete', done))
            }}
          />
        )
    }
  }

  return (
    <PaletteList
      state={list}
      onStateChange={setList}
      build={build}
      searched={searched}
      label="Pesquisar anotações, pastas e ações"
      placeholder="Pesquisar anotações, pastas e ações…"
      badge={BADGES[mode]}
      autoFocus={moved}
      isActive={(command) => !isNoteCommand(command) && (command.active?.(context) ?? false)}
      onChoose={choose}
      onActions={(item) => setSteps([{ type: 'actions', noteId: item.note.id }])}
      footer={(selected) => (
        <PaletteHints>
          <span>↑↓ navegar</span>
          <span>Enter {selected?.type === 'command' ? 'executar' : 'abrir'}</span>
          {selected?.type === 'note' && <span>Tab ações</span>}
          <span>Esc fechar</span>
          {list.query === '' && <span className="ml-auto">&gt; comandos · @ anotações · # pastas</span>}
        </PaletteHints>
      )}
    />
  )
}
