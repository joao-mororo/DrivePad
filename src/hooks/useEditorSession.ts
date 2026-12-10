import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import { toast } from 'sonner'
import type { EditorHandle, SaveState } from '@/app/providers/WorkspaceProvider'
import { notesRepository } from '@/services/storage/notesRepository'
import type { Note } from '@/types/note'
import { debounce } from '@/utils/debounce'

export const SAVE_DELAY_MS = 400
const RETRY_DELAY_MS = 3000

interface ViewState {
  start: number
  end: number
  scrollTop: number
}

/** Caret and scroll position per note, kept for the session. */
const viewStates = new Map<string, ViewState>()

interface Options {
  /** `undefined` while loading: the editor keeps what it has. */
  note: Note | null | undefined
  textareaRef: RefObject<HTMLTextAreaElement | null>
  /** Persists a new note holding the text typed into the empty editor. */
  createFromDraft(content: string): Promise<Note>
  /** Makes a note the active one. */
  activate(id: string): void
  onSaveStateChange(state: SaveState): void
}

/**
 * Binds an uncontrolled textarea to a note.
 *
 * The textarea is never re-rendered from React state while typing, so native
 * undo/redo and the caret are untouched. Content is saved locally after a short
 * debounce, and immediately when the page is hidden, the note changes, the
 * editor loses focus or the user presses Ctrl+S. Saves run strictly in order.
 */
export function useEditorSession({
  note,
  textareaRef,
  createFromDraft,
  activate,
  onSaveStateChange,
}: Options): { handle: EditorHandle; onInput: () => void } {
  const boundId = useRef<string | null>(null)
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
          const rescued = await createRef.current(content)
          rescuedAs.current.set(id, rescued.id)
          if (boundId.current === id) boundId.current = rescued.id
          version = rescued.localVersion
          id = rescued.id
          activateRef.current(rescued.id)
          toast.warning('Esta anotação foi excluída em outra janela.', {
            description: `Suas alterações foram mantidas em "${rescued.title}".`,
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
    const textarea = textareaRef.current
    if (!textarea) return
    const id = boundId.current
    setState('dirty')
    if (id) {
      saver(id, textarea.value)
      return
    }
    // Empty editor: the first keystroke creates the note.
    if (creating.current) return
    creating.current = createRef.current(textarea.value)
      .then((created) => {
        boundId.current = created.id
        knownVersion.current = created.localVersion
        baseContent.current.set(created.id, created.content)
        const current = textareaRef.current?.value ?? ''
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
  }, [textareaRef, saver, setState])

  // Load a different note into the textarea.
  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (!textarea || note === undefined) return
    const nextId = note?.id ?? null
    if (boundId.current === nextId) return

    const previousId = boundId.current
    if (previousId) {
      viewStates.set(previousId, {
        start: textarea.selectionStart,
        end: textarea.selectionEnd,
        scrollTop: textarea.scrollTop,
      })
      void saver.flush()
    }

    boundId.current = nextId
    textarea.value = note?.content ?? ''
    if (note) baseContent.current.set(note.id, note.content)
    knownVersion.current = note?.localVersion ?? 0
    const view = nextId ? viewStates.get(nextId) : undefined
    const length = textarea.value.length
    textarea.setSelectionRange(Math.min(view?.start ?? 0, length), Math.min(view?.end ?? 0, length))
    textarea.scrollTop = view?.scrollTop ?? 0
    if (!saver.pending() && inFlight.current === 0) setState('saved')
  }, [note, textareaRef, saver, setState])

  // Apply changes made elsewhere (another tab, later: sync) when we have none pending.
  useEffect(() => {
    const textarea = textareaRef.current
    if (!note || !textarea || boundId.current !== note.id) return
    if (note.localVersion <= knownVersion.current) return
    if (saver.pending() || inFlight.current > 0) {
      // Unsaved typing wins on screen; the save will keep the other text as a copy.
      if (note.content !== baseContent.current.get(note.id)) replacedWhileTyping.current = true
      return
    }
    baseContent.current.set(note.id, note.content)
    if (textarea.value !== note.content) {
      const { selectionStart, selectionEnd, scrollTop } = textarea
      textarea.value = note.content
      const length = note.content.length
      textarea.setSelectionRange(Math.min(selectionStart, length), Math.min(selectionEnd, length))
      textarea.scrollTop = scrollTop
    }
    knownVersion.current = note.localVersion
  }, [note, textareaRef, saver])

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
      get textarea() {
        return textareaRef.current
      },
      flush,
      hasUnsavedChanges,
    }),
    [textareaRef, flush, hasUnsavedChanges],
  )

  return { handle, onInput }
}
