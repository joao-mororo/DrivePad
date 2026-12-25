import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { toast } from 'sonner'
import { ImagePlus, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { AssetStrip } from '@/components/editor/AssetStrip'
import { FindBar } from '@/components/editor/FindBar'
import { SourceEditor } from '@/components/editor/SourceEditor'
import { ONLY_MARKDOWN, useImageInsertion } from '@/components/editor/useImageInsertion'
import type { VisualEditorProps } from '@/components/editor/VisualEditor'
import { StatusBar } from '@/components/layout/StatusBar'
import type { CaretInfo, EditorSurface } from '@/editor/surface'
import { hasUnsavedFileChanges } from '@/features/files/saveFile'
import { sessionHandles } from '@/services/files/fileAccess'
import { formatOf } from '@/features/notes/noteRules'
import { useSettings } from '@/features/settings/useSettings'
import { useEditorSession } from '@/hooks/useEditorSession'
import { createWordCounter } from '@/utils/wordCount'

/**
 * Loads the visual editor the first time it is needed (from the app's own cache when offline).
 * `VisualEditor` is null until it is ready. `failed`: it will not be, until the page is reloaded.
 */
function useVisualEditor(enabled: boolean): { VisualEditor: ComponentType<VisualEditorProps> | null; failed: boolean } {
  const [component, setComponent] = useState<ComponentType<VisualEditorProps> | null>(null)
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
  return { VisualEditor: component, failed }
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
    nameOf,
  } = useWorkspace()
  const { settings, loaded } = useSettings()
  const { editorMode, wordWrap, fontSize, showStatusBar } = settings.preferences
  // Measured on the saved text: "not in the file" shows once what was typed is saved here.
  // Writable only with the file's handle from this page, which is given before its note opens.
  const localFile = activeNote?.localFile
  const activeContent = activeNote?.content
  const activeId = activeNote?.id
  const file = useMemo(
    () =>
      localFile && activeId && activeContent !== undefined
        ? { name: localFile.name, writable: !!sessionHandles.of(activeId), unsaved: hasUnsavedFileChanges({ content: activeContent, localFile }) }
        : null,
    [localFile, activeId, activeContent],
  )
  /** Where the editor in use puts its tools: next to the title. */
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null)
  const [surface, setSurface] = useState<EditorSurface | null>(null)
  const [caret, setCaret] = useState<CaretInfo>({ line: 1, column: 1, length: 0 })
  const [words, setWords] = useState(0)
  const [countWords] = useState(createWordCounter)

  // Plain-text notes are never formatted. While a note loads, the editor on screen stays.
  const [shown, setShown] = useState({ markdown: true, visual: false })
  // Nor is an editor chosen before the saved preference is known: the default is not the user's choice.
  if (activeNote !== undefined && loaded) {
    const markdown = activeNote === null || formatOf(activeNote) === 'markdown'
    const visual = markdown && editorMode === 'visual'
    if (shown.markdown !== markdown || shown.visual !== visual) setShown({ markdown, visual })
  }
  const { VisualEditor, failed } = useVisualEditor(loaded && editorMode === 'visual')
  const visual = shown.visual && VisualEditor !== null
  // Only while there is something to wait for: without the visual editor, the source is what there is to work with.
  const loadingVisual = !loaded || (shown.visual && !failed)

  const images = useImageInsertion({ editorRef, markdown: shown.markdown, ready })
  // In the traditional mode of a Markdown note there is no toolbar: the image button is alone next to the title.
  const sourceMarkdown = !visual && shown.markdown && !loadingVisual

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

  // Status bar: recomputed at most once per frame; the words only when the text changed.
  // Also when another version of the note was put in the editor, which the textarea does not announce.
  useEffect(() => {
    if (!surface) return
    let frame = 0
    let textChanged = false
    const update = (withText: boolean) => {
      textChanged ||= withText
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        setCaret(surface.getCaret())
        if (!textChanged) return
        textChanged = false
        setWords(countWords(surface.getText()))
      })
    }
    const onSelectionChange = () => {
      if (surface.contains(document.activeElement)) update(false)
    }
    update(true)
    const unsubscribe = surface.onTextChange(() => update(true))
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      cancelAnimationFrame(frame)
      unsubscribe()
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [surface, activeNote?.id, activeNote?.localVersion, countWords])

  const editorProps = {
    label: activeNote ? `Conteúdo de ${nameOf(activeNote)}` : 'Nova anotação',
    placeholder: activeNote ? '' : 'Comece a escrever…',
    readOnly: !ready,
    wordWrap,
    fontSize,
    onSurface: setSurface,
    onBlur: () => void saveNow(),
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-editor" aria-label="Editor">
      <header className="flex h-9 shrink-0 items-center gap-4 border-b px-4 pointer-coarse:h-10">
        {activeNote ? (
          <button
            type="button"
            className="min-w-0 truncate rounded-sm px-1 -mx-1 text-sm font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            title={`${nameOf(activeNote)}\nRenomear (F2)`}
            onClick={() => setDialog({ type: 'rename', noteId: activeNote.id })}
          >
            {nameOf(activeNote)}
          </button>
        ) : (
          <span className="min-w-0 truncate text-sm text-muted-foreground">Nova anotação</span>
        )}
        {/* Always there, after the title: what is put in it stays on the right, whatever the title does. */}
        <div ref={setToolbarSlot} className="ml-auto shrink-0">
          {sourceMarkdown && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Inserir imagem"
              title="Inserir imagem"
              disabled={!ready}
              // The caret stays where it is in the text.
              onMouseDown={(e) => e.preventDefault()}
              onClick={images.pick}
              className="-mr-1.5 pointer-coarse:size-8"
            >
              <ImagePlus />
            </Button>
          )}
        </div>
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

      {/* Images pasted or dropped are taken here, before the editor sees them. */}
      <div className="relative flex min-h-0 flex-1 flex-col" {...images.areaProps}>
        {visual ? (
          // Loaded once and kept in state: the same component on every render.
          // oxlint-disable-next-line react/static-components
          <VisualEditor {...editorProps} toolbarSlot={toolbarSlot} onInsertImage={images.pick} />
        ) : (
          <SourceEditor {...editorProps} markdown={shown.markdown} autoFocus={!isMobile} loadingVisual={loadingVisual} />
        )}
        {surface?.kind === 'source' && shown.markdown && !loadingVisual && <AssetStrip key={activeNote?.id} surface={surface} note={activeNote} />}
        {images.dragging && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-md border-2 border-dashed border-primary/40 bg-background/70 text-sm text-muted-foreground"
          >
            {shown.markdown ? 'Solte para inserir' : ONLY_MARKDOWN}
          </div>
        )}
        <input {...images.inputProps} />
      </div>

      {showStatusBar && <StatusBar caret={caret} words={words} fontSize={fontSize} wordWrap={wordWrap} file={file} />}
    </section>
  )
}
