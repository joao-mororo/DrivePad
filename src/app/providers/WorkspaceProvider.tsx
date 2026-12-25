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
import { clearNoteLink, linkedNoteId, openInNewTab } from '@/features/notes/noteLink'
import { useNotes } from '@/features/notes/useNotes'
import { formatOf, MARKDOWN_MIME_TYPE, toFileName, type TitleValidation } from '@/features/notes/noteRules'
import { useSettings } from '@/features/settings/useSettings'
import { useCurrentAccount } from '@/features/sync/useSync'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { saveNoteToFile } from '@/components/files/saveNoteToFile'
import { isFromFile, REMOVED_DESCRIPTION } from '@/features/files/fileNoteRemoval'
import { hasUnsavedFileChanges } from '@/features/files/saveFile'
import { reportStorageError } from '@/lib/reportStorageError'
import { browserFileAccess, sessionHandles } from '@/services/files/fileAccess'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { Note } from '@/types/note'

export type SaveState = 'saved' | 'dirty' | 'saving' | 'error'

/** What the editor exposes to menus and shortcuts. */
export interface EditorHandle {
  /** The active editor, whatever the mode. Null while it loads. */
  readonly surface: EditorSurface | null
  /**
   * Changes when another note is opened in the editor (not when a new note is created from what was typed, nor when
   * the editing mode changes): work started for one note, such as storing an image, is never finished in another.
   */
  readonly document: number
  /** Persists any pending change immediately. */
  flush(): Promise<void>
  hasUnsavedChanges(): boolean
}

export type WorkspaceDialog =
  | { type: 'quick-open' }
  | { type: 'command-palette' }
  | { type: 'rename'; noteId: string }
  /** `onCreated`: not called if the user gives up. */
  | { type: 'folder-create'; parentId: string | null; onCreated?(): void }
  | { type: 'folder-rename'; folderId: string }
  | { type: 'folder-delete'; folderId: string }
  /** Confirms removing a note opened from a file of this computer (the file itself is never touched). */
  | { type: 'note-remove'; noteId: string }
  /** "Baixar como ZIP" of a folder, while it is being made (not `folder-…`: that is FolderDialogs). */
  | { type: 'zip-download'; folderId: string }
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
  /** The one open in this tab before the current one, if it still exists: going back and forth alternates the two. */
  previousNote: Note | null
  /** False if there is none. */
  openPreviousNote(): boolean
  /** In another browser tab; this one stays as it is. Call it directly from the click or key. */
  openNoteInNewTab(id: string): void
  /** In the root, unless a folder is given. Like the other actions here, tells the user if it fails; false then. */
  createNote(folderId?: string): Promise<boolean>
  createNoteFromDraft(content: string, fromId?: string): Promise<Note>
  activateNote(id: string): void
  /** False until the notes and the last opened note have been read. */
  ready: boolean
  deleteNote(id: string): Promise<boolean>
  /** Creates an independent copy in the same folder and opens it. Null if it could not. */
  duplicateNote(id: string): Promise<Note | null>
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
  // `lastOpenedId` is shared by all tabs and only says where to start: from then on, what
  // another tab opens must not change the note of this one.
  const [startId, setStartId] = useState<string | null>(null)
  /** The note this tab was opened for (see `noteLink.ts`). */
  const [linkedId] = useState(() => linkedNoteId())
  const linkWorks = linkedId !== null && (notes?.some((n) => n.id === linkedId) ?? false)
  const preferredId = startId ?? (linkWorks ? linkedId : lastOpenedId)
  const autoId =
    notes && settingsLoaded ? (notes.some((n) => n.id === preferredId) ? preferredId : (notes[0]?.id ?? null)) : undefined
  if (autoId && autoId !== startId) setStartId(autoId)
  const activeNoteId = selectedId === undefined ? autoId : selectedId
  const initialized = activeNoteId !== undefined

  // Every note shown in this tab, the last one first. Not stored nor shared: each tab goes back
  // to its own. Deleted ones stay, only skipped, so that a restored one is found again.
  const [opened, setOpened] = useState<readonly string[]>([])
  if (activeNoteId && opened[0] !== activeNoteId) setOpened([activeNoteId, ...opened.filter((id) => id !== activeNoteId)])
  const previousNote = useMemo(() => {
    for (const id of opened) {
      const note = id === activeNoteId ? undefined : notes?.find((n) => n.id === id)
      if (note) return note
    }
    return null
  }, [opened, activeNoteId, notes])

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

  // Every way of opening a note ends here. Written only when this tab opens one, never in answer
  // to what is stored: two tabs correcting each other's value would go on forever.
  const openId = activeNote?.id
  useEffect(() => {
    if (openId === undefined) return
    settingsRepository.recordOpenedNote(openId).catch((error) => console.error('Saving the last opened note failed', error))
  }, [openId])

  useEffect(() => {
    if (linkedId === null || activeNoteId === undefined || activeNoteId === linkedId) return
    clearNoteLink()
  }, [linkedId, activeNoteId])
  const linkBroken = linkedId !== null && initialized && startId !== linkedId && !opened.includes(linkedId)
  useEffect(() => {
    if (linkBroken) toast.error('Esta anotação não foi encontrada neste dispositivo.', { id: 'note-link' })
  }, [linkBroken])

  const sidebarOpen = isMobile ? mobileSidebarOpen : settings.preferences.sidebarOpen
  const setSidebarOpen = useCallback(
    (open: boolean) => {
      if (isMobile) setMobileSidebarOpen(open)
      else void settingsRepository.updatePreferences({ sidebarOpen: open })
    },
    [isMobile],
  )

  const revealFolder = folders.reveal
  const { revealHere, map: folderMap } = folders
  // Opened for a note inside folders: show where it is, once, without touching the other tabs.
  const linkedFolderId = linkWorks ? folderIdOf(notes!.find((n) => n.id === linkedId)!) : null
  const linkRevealed = useRef(false)
  useEffect(() => {
    if (linkRevealed.current || linkedFolderId === null || !folderMap.has(linkedFolderId)) return
    linkRevealed.current = true
    revealHere(linkedFolderId)
  }, [linkedFolderId, folderMap, revealHere])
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

  const openPreviousNote = useCallback(() => {
    if (!previousNote) return false
    openNote(previousNote.id)
    return true
  }, [previousNote, openNote])

  const openNoteInNewTab = useCallback((id: string) => {
    void editorRef.current?.flush() // the new tab reads what was just typed
    openInNewTab(id)
  }, [])

  const createNote = useCallback(async (folderId?: string) => {
    try {
      await editorRef.current?.flush()
      const note = await notesRepository.create({ accountId: accountIdRef.current, folderId })
      setActiveNoteId(note.id)
      revealFolder(folderIdOf(note))
      if (isMobile) setMobileSidebarOpen(false)
      requestAnimationFrame(() => editorRef.current?.surface?.focus())
      return true
    } catch (error) {
      reportStorageError('Não foi possível criar a anotação.', error)
      return false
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
        if (!removed) return false
        if (id === activeNoteId) {
          const rest = notes?.filter((n) => n.id !== id) ?? []
          setActiveNoteId(rest[Math.min(Math.max(index, 0), rest.length - 1)]?.id ?? null)
        }
        const note = notes?.find((n) => n.id === id)
        const name = note ? nameOf(note) : 'Anotação'
        // The same deletion either way; only what it is called changes for a note from a file of this computer.
        toast(isFromFile(note) ? `"${name}" foi removida do DrivePad.` : `"${name}" foi excluída.`, {
          ...(isFromFile(note) ? { description: REMOVED_DESCRIPTION } : {}),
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
        return true
      } catch (error) {
        reportStorageError('Não foi possível excluir a anotação.', error)
        return false
      }
    },
    [activeNoteId, notes, nameOf],
  )

  const duplicateNote = useCallback(
    async (id: string) => {
      try {
        if (id === activeNoteId) await editorRef.current?.flush() // the copy includes what was just typed
        const copy = await notesRepository.duplicate(id)
        if (copy) {
          openNote(copy.id)
          revealFolder(folderIdOf(copy)) // not in the list yet, so `openNote` does not know where it is
        }
        return copy
      } catch (error) {
        reportStorageError('Não foi possível duplicar a anotação.', error)
        return null
      }
    },
    [activeNoteId, openNote, revealFolder],
  )

  const renameNote = useCallback(async (id: string, title: string) => {
    try {
      return await notesRepository.rename(id, title)
    } catch (error) {
      reportStorageError('Não foi possível renomear a anotação.', error)
      return { ok: false, error: 'Erro ao gravar no dispositivo.' } as const
    }
  }, [])

  const downloadActive = useCallback(async () => {
    if (!activeNote) return
    await editorRef.current?.flush()
    // As stored (the flush above just saved it), with the note's own line breaks.
    const content = (await notesRepository.get(activeNote.id))?.content ?? activeNote.content
    const url = URL.createObjectURL(new Blob([content], { type: `${formatOf(activeNote) === 'markdown' ? MARKDOWN_MIME_TYPE : 'text/plain'};charset=utf-8` }))
    const link = document.createElement('a')
    link.href = url
    link.download = activeNote.localFile?.name ?? toFileName(activeNote)
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [activeNote])

  /** Saves on this device and, for a note opened from a file it can write into, into that file too. */
  const saveNow = useCallback(async () => {
    const note = activeNote
    const handle = note?.localFile && sessionHandles.of(note.id)
    // Asked at once, while the key or click still counts as the user's; not at all when the file already has it.
    const permission = note && handle && (editorRef.current?.hasUnsavedChanges() || hasUnsavedFileChanges(note)) ? browserFileAccess.canWrite(handle, true) : null
    await editorRef.current?.flush()
    if (note && permission) await saveNoteToFile(note.id, permission, () => void downloadActive())
  }, [activeNote, downloadActive])

  const value: WorkspaceContextValue = {
    notes,
    nameOf,
    folders,
    activeNote,
    openNote,
    previousNote,
    openPreviousNote,
    openNoteInNewTab,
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
