import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { toast } from 'sonner'
import type { EditorHandle, SaveState } from '@/app/providers/WorkspaceProvider'
import type { EditorSurface } from '@/editor/surface'
import { displayTitle } from '@/features/notes/displayName'
import { notesRepository } from '@/services/storage/notesRepository'
import type { Note } from '@/types/note'
import { debounce } from '@/utils/debounce'
import { detectEol, toEditorText, toStoredText, type Eol } from '@/utils/eol'

export const SAVE_DELAY_MS = 400
const RETRY_DELAY_MS = 3000

interface ViewState {
  start: number
  end: number
  scrollTop: number
  /** Scroll positions only make sense in the mode they were taken in. */
  kind: EditorSurface['kind']
}

/** Caret and scroll position per note, kept for the session. */
const viewStates = new Map<string, ViewState>()

interface Options {
  /** `undefined` while loading: the editor keeps what it has. */
  note: Note | null | undefined
  /** The editor of the current mode; null while it is being loaded. Changing it mid-edit loses nothing. */
  surface: EditorSurface | null
  /** Persists a new note holding the text typed into the empty editor (or rescued from the deleted note `fromId`). */
  createFromDraft(content: string, fromId?: string): Promise<Note>
  /** Makes a note the active one. */
  activate(id: string): void
  onSaveStateChange(state: SaveState): void
}

/**
 * Binds an uncontrolled editor (either mode) to a note.
 *
 * The editor is never re-rendered from React state while typing, so its
 * undo/redo and caret are untouched. Content is saved locally after a short
 * debounce, and immediately when the page is hidden, the note changes, the
 * editor loses focus or the user presses Ctrl+S. Saves run strictly in order.
 */
export function useEditorSession({
  note,
  surface,
  createFromDraft,
  activate,
  onSaveStateChange,
}: Options): { handle: EditorHandle } {
  const boundId = useRef<string | null>(null)
  /** How many notes the editor has opened: what was started for one note is not finished in another. */
  const documents = useRef(0)
  const surfaceRef = useRef<EditorSurface | null>(null)
  /** Line breaks of the open note, restored when saving. */
  const eol = useRef<Eol>('\n')
  /** What the previous editor had when the mode changed: handed over to the next one. */
  const handover = useRef<{ text: string; view: ViewState } | null>(null)
  /** Caret and scroll of the replaced editor, until the next note is loaded. */
  const outgoing = useRef<ViewState | null>(null)
  const knownVersion = useRef(0)
  const inFlight = useRef(0)
  const chain = useRef<Promise<void>>(Promise.resolve())
  const creating = useRef<Promise<void> | null>(null)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const errorToastShown = useRef(false)
  /** Notes deleted elsewhere whose pending text was saved under a new id. */
  const rescuedAs = useRef(new Map<string, string>())
  /** Per note, the stored text the typing started from (to detect changes made elsewhere meanwhile). */
  const baseContent = useRef(new Map<string, string>())
  /** A change from elsewhere arrived while typing was pending: it gets replaced (and kept as a copy). */
  const replacedWhileTyping = useRef(false)

  const stateRef = useRef<SaveState>('saved')
  const onStateRef = useRef(onSaveStateChange)
  const createRef = useRef(createFromDraft)
  const activateRef = useRef(activate)
  useLayoutEffect(() => {
    onStateRef.current = onSaveStateChange
    createRef.current = createFromDraft
    activateRef.current = activate
  })
  const setState = useCallback((state: SaveState) => {
    if (stateRef.current === state) return
    stateRef.current = state
    onStateRef.current(state)
  }, [])

  // `saver` is created once; it reaches the latest closures through refs.
  const saverRef = useRef<ReturnType<typeof debounce<[string, string]>> | null>(null)

  const persist = useCallback(
    async (noteId: string, content: string) => {
      let id = rescuedAs.current.get(noteId) ?? noteId
      inFlight.current++
      setState('saving')
      try {
        let version = await notesRepository.updateContent(id, content, baseContent.current.get(id))
        if (version === null) {
          // The note was deleted elsewhere (another tab) while being edited here:
          // keep the text as a new note instead of dropping it.
          const rescued = await createRef.current(content, id)
          rescuedAs.current.set(id, rescued.id)
          if (boundId.current === id) boundId.current = rescued.id
          version = rescued.localVersion
          id = rescued.id
          activateRef.current(rescued.id)
          toast.warning('Esta anotação foi excluída em outra janela.', {
            description: `Suas alterações foram mantidas em "${displayTitle(rescued.title)}".`,
          })
        }
        baseContent.current.set(id, content)
        if (version !== null && boundId.current === id) {
          knownVersion.current = Math.max(knownVersion.current, version)
        }
        if (replacedWhileTyping.current) {
          replacedWhileTyping.current = false
          toast.warning('Esta anotação foi alterada em outro lugar enquanto você digitava.', {
            description: 'O seu texto foi mantido. A outra versão está em Arquivo → Versões guardadas.',
          })
        }
        errorToastShown.current = false
        inFlight.current--
        if (saverRef.current?.pending()) setState('dirty')
        else if (inFlight.current === 0) setState('saved')
      } catch (error) {
        inFlight.current--
        setState('error')
        console.error('Local save failed', error)
        if (!errorToastShown.current) {
          errorToastShown.current = true
          toast.error('Não foi possível salvar no dispositivo.', {
            description: 'Suas alterações continuam na tela. Tentando novamente…',
          })
        }
        if (retryTimer.current) clearTimeout(retryTimer.current)
        retryTimer.current = setTimeout(() => {
          const saver = saverRef.current
          if (!saver) return
          // Newer typing supersedes the failed snapshot.
          if (!saver.pending()) saver(id, content)
          void saver.flush()
        }, RETRY_DELAY_MS)
      }
    },
    [setState],
  )

  // The closure only touches refs when the debounced save runs, never during render.
  const saver = useMemo(
    () =>
      // oxlint-disable-next-line react/refs
      debounce((id: string, content: string) => {
        chain.current = chain.current.then(() => persist(id, content))
        return chain.current
      }, SAVE_DELAY_MS),
    [persist],
  )
  useLayoutEffect(() => {
    saverRef.current = saver
  }, [saver])

  const flush = useCallback(async () => {
    if (creating.current) await creating.current
    await saver.flush()
    await chain.current
  }, [saver])

  const hasUnsavedChanges = useCallback(
    () => saver.pending() || inFlight.current > 0 || creating.current !== null || stateRef.current === 'error',
    [saver],
  )

  const onInput = useCallback(() => {
    const surface = surfaceRef.current
    if (!surface) return
    const id = boundId.current
    setState('dirty')
    if (id) {
      saver(id, toStoredText(surface.getText(), eol.current))
      return
    }
    // Empty editor: the first keystroke creates the note.
    if (creating.current) return
    creating.current = createRef.current(surface.getText())
      .then((created) => {
        boundId.current = created.id
        knownVersion.current = created.localVersion
        baseContent.current.set(created.id, created.content)
        const current = surfaceRef.current?.getText() ?? handover.current?.text ?? created.content
        if (current !== created.content) saver(created.id, current)
        else setState('saved')
        activateRef.current(created.id)
      })
      .catch((error: unknown) => {
        console.error('Could not create note from draft', error)
        setState('error')
        toast.error('Não foi possível criar a anotação no dispositivo.')
      })
      .finally(() => {
        creating.current = null
      })
  }, [saver, setState])

  // The editing mode changed (or the editor was mounted): the new editor takes over the text as it
  // is on screen, not as last saved, so typing that is still pending goes along.
  useLayoutEffect(() => {
    if (!surface) return
    surfaceRef.current = surface
    const previous = handover.current
    handover.current = null
    outgoing.current = previous?.view ?? null
    if (previous) surface.load(previous.text, { ...previous.view, scrollTop: previous.view.kind === surface.kind ? previous.view.scrollTop : null })
    const unsubscribe = surface.onTextChange(onInput)
    return () => {
      unsubscribe()
      handover.current = { text: surface.getText(), view: { ...surface.getSelection(), scrollTop: surface.getScrollTop(), kind: surface.kind } }
      surfaceRef.current = null
    }
  }, [surface, onInput])

  // Load a different note into the editor.
  useLayoutEffect(() => {
    if (!surface || note === undefined) return
    const nextId = note?.id ?? null
    const left = outgoing.current
    outgoing.current = null
    if (boundId.current === nextId) return

    const previousId = boundId.current
    if (previousId) {
      // With another mode for the new note, the previous editor's position was taken when it was replaced.
      viewStates.set(previousId, left ?? { ...surface.getSelection(), scrollTop: surface.getScrollTop(), kind: surface.kind })
      void saver.flush()
    }

    boundId.current = nextId
    documents.current++
    eol.current = detectEol(note?.content ?? '')
    if (note) baseContent.current.set(note.id, note.content)
    knownVersion.current = note?.localVersion ?? 0
    const view = nextId ? viewStates.get(nextId) : undefined
    surface.load(toEditorText(note?.content ?? ''), view && { ...view, scrollTop: view.kind === surface.kind ? view.scrollTop : null })
    if (!saver.pending() && inFlight.current === 0) setState('saved')
  }, [note, surface, saver, setState])

  // Apply changes made elsewhere (another tab, sync) when we have none pending.
  useEffect(() => {
    if (!note || !surface || boundId.current !== note.id) return
    if (note.localVersion <= knownVersion.current) return
    if (saver.pending() || inFlight.current > 0) {
      // Unsaved typing wins on screen; the save will keep the other text as a copy.
      if (note.content !== baseContent.current.get(note.id)) replacedWhileTyping.current = true
      return
    }
    baseContent.current.set(note.id, note.content)
    eol.current = detectEol(note.content)
    const text = toEditorText(note.content)
    if (surface.getText() !== text) surface.replaceText(text)
    knownVersion.current = note.localVersion
  }, [note, surface, saver])

  // Never lose typing to a closed tab, a hidden app or a blur.
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === 'hidden') void flush()
    }
    const onPageHide = () => void flush()
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedChanges()) return
      void flush()
      event.preventDefault()
    }
    document.addEventListener('visibilitychange', onHidden)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('beforeunload', onBeforeUnload)
      void flush()
      if (retryTimer.current) clearTimeout(retryTimer.current)
    }
  }, [flush, hasUnsavedChanges])

  const handle = useMemo<EditorHandle>(
    () => ({
      get surface() {
        return surfaceRef.current
      },
      get document() {
        return documents.current
      },
      flush,
      hasUnsavedChanges,
    }),
    [flush, hasUnsavedChanges],
  )

  return { handle }
}
