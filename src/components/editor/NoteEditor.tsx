import { useEffect, useRef, useState, type ComponentType } from 'react'
import { toast } from 'sonner'
import { TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { FindBar } from '@/components/editor/FindBar'
import { SourceEditor, type EditorViewProps } from '@/components/editor/SourceEditor'
import { StatusBar } from '@/components/layout/StatusBar'
import type { CaretInfo, EditorSurface } from '@/editor/surface'
import { formatOf, toFileName } from '@/features/notes/noteRules'
import { useSettings } from '@/features/settings/useSettings'
import { useEditorSession } from '@/hooks/useEditorSession'
import { formatFull, formatRelative } from '@/utils/date'

/** Loads the visual editor the first time it is needed (from the app's own cache when offline). Null until it is ready. */
function useVisualEditor(enabled: boolean): ComponentType<EditorViewProps> | null {
  const [component, setComponent] = useState<ComponentType<EditorViewProps> | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!enabled || component || failed) return
    let active = true
    import('@/components/editor/VisualEditor').then(
      (m) => active && setComponent(() => m.default),
      (error: unknown) => {
        console.error('Could not load the visual editor', error)
        if (!active) return
        setFailed(true)
        toast.warning('Não foi possível abrir a formatação visual.', {
          description: 'A anotação continua disponível no modo Markdown. Recarregue a página para tentar de novo.',
        })
      },
    )
    return () => {
      active = false
    }
  }, [enabled, component, failed])
  return component
}

export function NoteEditor() {
  const {
    activeNote,
    editorRef,
    createNoteFromDraft,
    activateNote,
    setSaveState,
    findOpen,
    setFindOpen,
    setDialog,
    saveNow,
    isMobile,
    ready,
  } = useWorkspace()
  const { settings, loaded } = useSettings()
  const { editorMode, wordWrap, fontSize, showStatusBar } = settings.preferences
  const [surface, setSurface] = useState<EditorSurface | null>(null)
  const [caret, setCaret] = useState<CaretInfo>({ line: 1, column: 1, length: 0 })

  // Plain-text notes are never formatted. While a note loads, the editor on screen stays.
  const [shown, setShown] = useState({ markdown: true, visual: false })
  // Nor is an editor chosen before the saved preference is known: the default is not the user's choice.
  if (activeNote !== undefined && loaded) {
    const markdown = activeNote === null || formatOf(activeNote) === 'markdown'
    const visual = markdown && editorMode === 'visual'
    if (shown.markdown !== markdown || shown.visual !== visual) setShown({ markdown, visual })
  }
  const VisualEditor = useVisualEditor(loaded && editorMode === 'visual')
  const visual = shown.visual && VisualEditor !== null

  const { handle } = useEditorSession({
    note: activeNote,
    surface,
    createFromDraft: createNoteFromDraft,
    activate: activateNote,
    onSaveStateChange: setSaveState,
  })

  useEffect(() => {
    editorRef.current = handle
    return () => {
      if (editorRef.current === handle) editorRef.current = null
    }
  }, [editorRef, handle])

  // When one editor replaces the other, the focus goes along if it was in the text.
  const wantsFocus = useRef(!isMobile)
  useEffect(() => {
    if (!surface) return
    if (wantsFocus.current) surface.focus()
    const onFocusIn = (e: FocusEvent) => {
      wantsFocus.current = surface.contains(e.target)
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [surface])

  // Status bar: recomputed at most once per frame.
  useEffect(() => {
    if (!surface) return
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => setCaret(surface.getCaret()))
    }
    const onSelectionChange = () => {
      if (surface.contains(document.activeElement)) update()
    }
    update()
    const unsubscribe = surface.onTextChange(update)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      cancelAnimationFrame(frame)
      unsubscribe()
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [surface, activeNote?.id])

  const editorProps = {
    label: activeNote ? `Conteúdo de ${activeNote.title}` : 'Nova anotação',
    placeholder: activeNote ? '' : 'Comece a escrever…',
    readOnly: !ready,
    wordWrap,
    fontSize,
    onSurface: setSurface,
    onBlur: () => void saveNow(),
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-editor" aria-label="Editor">
      <header className="flex h-9 shrink-0 items-center gap-3 border-b px-4">
        {activeNote ? (
          <>
            <button
              type="button"
              className="min-w-0 truncate rounded-sm px-1 -mx-1 text-sm font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              title="Renomear (F2)"
              onClick={() => setDialog({ type: 'rename', noteId: activeNote.id })}
            >
              {toFileName(activeNote)}
            </button>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground" title={formatFull(activeNote.updatedAt)}>
              Editado {formatRelative(activeNote.updatedAt)}
            </span>
          </>
        ) : (
          <span className="text-sm text-muted-foreground">Nova anotação</span>
        )}
      </header>

      {activeNote?.conflict && (
        <div role="alert" className="flex shrink-0 items-center gap-2 border-b bg-amber-50 px-4 py-1.5 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <TriangleAlert className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            {activeNote.conflict.kind === 'deleted-remotely'
              ? 'Esta anotação foi excluída no Google Drive, mas tem alterações aqui.'
              : 'Esta anotação também foi alterada em outro lugar. As duas versões foram guardadas.'}{' '}
            Você pode continuar escrevendo.
          </span>
          <Button size="xs" variant="outline" className="shrink-0" onClick={() => setDialog({ type: 'conflict', noteId: activeNote.id })}>
            Resolver…
          </Button>
        </div>
      )}

      {findOpen && <FindBar surface={surface} onClose={() => setFindOpen(false)} />}

      {visual ? (
        // Loaded once and kept in state: the same component on every render.
        // oxlint-disable-next-line react/static-components
        <VisualEditor {...editorProps} />
      ) : (
        <SourceEditor {...editorProps} markdown={shown.markdown} autoFocus={!isMobile} loadingVisual={shown.visual || !loaded} />
      )}

      {showStatusBar && <StatusBar caret={caret} fontSize={fontSize} wordWrap={wordWrap} />}
    </section>
  )
}
