import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { toast } from 'sonner'
import { useLiveQuery } from 'dexie-react-hooks'
import type { EditorSurface } from '@/editor/surface'
import { folderIdOf } from '@/features/folders/folderRules'
import { useFolderWorkspace, type FolderWorkspace, type MovableItem } from '@/features/folders/useFolderWorkspace'
import { ambiguousNames, displayTitle } from '@/features/notes/displayName'
import { useNotes } from '@/features/notes/useNotes'
import { formatOf, MARKDOWN_MIME_TYPE, toFileName, type TitleValidation } from '@/features/notes/noteRules'
import { useSettings } from '@/features/settings/useSettings'
import { useCurrentAccount } from '@/features/sync/useSync'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { reportStorageError } from '@/lib/reportStorageError'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { Note } from '@/types/note'

export type SaveState = 'saved' | 'dirty' | 'saving' | 'error'

/** What the editor exposes to menus and shortcuts. */
export interface EditorHandle {
  /** The active editor, whatever the mode. Null while it loads. */
  readonly surface: EditorSurface | null
  /** Persists any pending change immediately. */
  flush(): Promise<void>
  hasUnsavedChanges(): boolean
}

export type WorkspaceDialog =
  | { type: 'quick-open' }
  | { type: 'rename'; noteId: string }
  | { type: 'folder-create'; parentId: string | null }
  | { type: 'folder-rename'; folderId: string }
  | { type: 'folder-delete'; folderId: string }
  | { type: 'move'; item: MovableItem }
  | { type: 'settings' }
  /** Without noteId: pick among the notes in conflict. */
  | { type: 'conflict'; noteId?: string }
  | { type: 'revisions' }
  | { type: 'install' }
  | null

interface WorkspaceContextValue {
  notes: Note[] | undefined
  /** What to call a note on screen (no extension). The file name is `toFileName()`. */
  nameOf(note: Note): string
  folders: FolderWorkspace
  /** `undefined` while loading, `null` when the empty editor is shown. */
  activeNote: Note | null | undefined
  openNote(id: string): void
  /** In the root, unless a folder is given. */
  createNote(folderId?: string): Promise<void>
  createNoteFromDraft(content: string, fromId?: string): Promise<Note>
  activateNote(id: string): void
  /** False until the notes and the last opened note have been read. */
  ready: boolean
  deleteNote(id: string): Promise<void>
  /** Creates an independent `.md` copy and opens it. */
  duplicateNote(id: string): Promise<void>
  renameNote(id: string, title: string): Promise<TitleValidation>
  saveNow(): Promise<void>
  downloadActive(): Promise<void>

  isMobile: boolean
  sidebarOpen: boolean
  setSidebarOpen(open: boolean): void

  dialog: WorkspaceDialog
  setDialog(dialog: WorkspaceDialog): void
  findOpen: boolean
  setFindOpen(open: boolean): void

  saveState: SaveState
  setSaveState(state: SaveState): void
  editorRef: RefObject<EditorHandle | null>
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const notes = useNotes()
  const { settings, loaded: settingsLoaded } = useSettings()
  const isMobile = useMediaQuery('(max-width: 767px)')
  const editorRef = useRef<EditorHandle | null>(null)

  /** `undefined` until the user picks a note: then the last opened (or most recent) one is shown. */
  const [selectedId, setActiveNoteId] = useState<string | null | undefined>(undefined)
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [dialog, setDialog] = useState<WorkspaceDialog>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('saved')

  // Notes created while an account is connected (even waiting for re-authorization)
  // belong to it; with no account they stay local-only (docs/ARCHITECTURE.md §8.1).
  const accountId = useCurrentAccount()?.accountId ?? null
  const folders = useFolderWorkspace(accountId, settings.preferences)
  const accountIdRef = useRef(accountId)
  useEffect(() => {
    accountIdRef.current = accountId
  }, [accountId])

  const lastOpenedId = settings.preferences.lastOpenedNoteId
  const autoId =
    notes && settingsLoaded ? (notes.some((n) => n.id === lastOpenedId) ? lastOpenedId : (notes[0]?.id ?? null)) : undefined
  const activeNoteId = selectedId === undefined ? autoId : selectedId
  const initialized = activeNoteId !== undefined

  // Read the active note by id rather than from the list: a note that was just
  // created is selected before the list query sees it, and the editor must not
  // mistake that gap for "no note". The id is echoed back to detect stale results.
  const activeResult = useLiveQuery(
    async () => (activeNoteId ? { id: activeNoteId, note: (await notesRepository.get(activeNoteId)) ?? null } : null),
    [activeNoteId],
  )
  /** `undefined` while loading; `null` when no note is open (empty editor). */
  const activeNote: Note | null | undefined =
    activeNoteId === undefined
      ? undefined
      : activeNoteId === null
        ? null
        : activeResult?.id !== activeNoteId
          ? undefined
          : activeResult.note && activeResult.note.deletedAt === null
            ? activeResult.note
            : null

  // Remember the open note across sessions (writes to IndexedDB only).
  const openId = activeNote?.id
  useEffect(() => {
    if (openId !== undefined && openId !== lastOpenedId) {
      void settingsRepository.updatePreferences({ lastOpenedNoteId: openId })
    }
  }, [openId, lastOpenedId])

  const sidebarOpen = isMobile ? mobileSidebarOpen : settings.preferences.sidebarOpen
  const setSidebarOpen = useCallback(
    (open: boolean) => {
      if (isMobile) setMobileSidebarOpen(open)
      else void settingsRepository.updatePreferences({ sidebarOpen: open })
    },
    [isMobile],
  )

  const revealFolder = folders.reveal
  const openNote = useCallback(
    (id: string) => {
      void editorRef.current?.flush()
      setActiveNoteId(id)
      setFindOpen(false)
      const note = notes?.find((n) => n.id === id)
      if (note) revealFolder(folderIdOf(note)) // opened by the search: show where it is
      if (isMobile) setMobileSidebarOpen(false)
      else requestAnimationFrame(() => editorRef.current?.surface?.focus())
    },
    [isMobile, notes, revealFolder],
  )

  const createNote = useCallback(async (folderId?: string) => {
    try {
      await editorRef.current?.flush()
      const note = await notesRepository.create({ accountId: accountIdRef.current, folderId })
      setActiveNoteId(note.id)
      revealFolder(folderIdOf(note))
      if (isMobile) setMobileSidebarOpen(false)
      requestAnimationFrame(() => editorRef.current?.surface?.focus())
    } catch (error) {
      reportStorageError('Não foi possível criar a anotação.', error)
    }
  }, [isMobile, revealFolder])

  /** Creates the note for text typed into the empty editor; the editor activates it. */
  const createNoteFromDraft = useCallback(
    async (content: string, fromId?: string) => {
      // Text rescued from a note deleted elsewhere keeps being what it was.
      const source = fromId ? await notesRepository.get(fromId) : undefined
      return notesRepository.create({
        content,
        accountId: accountIdRef.current,
        ...(source ? { format: formatOf(source) } : {}),
      })
    },
    [],
  )

  const activateNote = useCallback((id: string) => setActiveNoteId(id), [])

  const ambiguous = useMemo(() => ambiguousNames(notes ?? []), [notes])
  const nameOf = useCallback((note: Note) => ambiguous.get(note.id) ?? displayTitle(note.title), [ambiguous])

  const deleteNote = useCallback(
    async (id: string) => {
      try {
        if (id === activeNoteId) await editorRef.current?.flush()
        const index = notes?.findIndex((n) => n.id === id) ?? -1
        const removed = await notesRepository.remove(id)
        if (!removed) return
        if (id === activeNoteId) {
          const rest = notes?.filter((n) => n.id !== id) ?? []
          setActiveNoteId(rest[Math.min(Math.max(index, 0), rest.length - 1)]?.id ?? null)
        }
        const note = notes?.find((n) => n.id === id)
        toast(`"${note ? nameOf(note) : 'Anotação'}" foi excluída.`, {
          duration: 8000,
          action: {
            label: 'Desfazer',
            onClick: () => {
              void notesRepository.restore(id).then((note) => {
                if (note) setActiveNoteId(note.id)
              })
            },
          },
        })
      } catch (error) {
        reportStorageError('Não foi possível excluir a anotação.', error)
      }
    },
    [activeNoteId, notes, nameOf],
  )

  const duplicateNote = useCallback(
    async (id: string) => {
      try {
        if (id === activeNoteId) await editorRef.current?.flush() // the copy includes what was just typed
        const copy = await notesRepository.duplicate(id)
        if (copy) openNote(copy.id)
      } catch (error) {
        reportStorageError('Não foi possível duplicar a anotação.', error)
      }
    },
    [activeNoteId, openNote],
  )

  const renameNote = useCallback(async (id: string, title: string) => {
    try {
      return await notesRepository.rename(id, title)
    } catch (error) {
      reportStorageError('Não foi possível renomear a anotação.', error)
      return { ok: false, error: 'Erro ao gravar no dispositivo.' } as const
    }
  }, [])

  const saveNow = useCallback(async () => {
    await editorRef.current?.flush()
  }, [])

  const downloadActive = useCallback(async () => {
    if (!activeNote) return
    await editorRef.current?.flush()
    // As stored (the flush above just saved it), with the note's own line breaks.
    const content = (await notesRepository.get(activeNote.id))?.content ?? activeNote.content
    const url = URL.createObjectURL(new Blob([content], { type: `${formatOf(activeNote) === 'markdown' ? MARKDOWN_MIME_TYPE : 'text/plain'};charset=utf-8` }))
    const link = document.createElement('a')
    link.href = url
    link.download = toFileName(activeNote)
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [activeNote])

  const value: WorkspaceContextValue = {
    notes,
    nameOf,
    folders,
    activeNote,
    openNote,
    createNote,
    createNoteFromDraft,
    activateNote,
    ready: initialized,
    deleteNote,
    duplicateNote,
    renameNote,
    saveNow,
    downloadActive,
    isMobile,
    sidebarOpen,
    setSidebarOpen,
    dialog,
    setDialog,
    findOpen,
    setFindOpen,
    saveState,
    setSaveState,
    editorRef,
  }

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext)
  if (!ctx) throw new Error('useWorkspace must be used inside WorkspaceProvider')
  return ctx
}
