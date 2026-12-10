import { useCallback, useEffect, useRef, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { FindBar } from '@/components/editor/FindBar'
import { StatusBar, type CaretInfo } from '@/components/layout/StatusBar'
import { toFileName } from '@/features/notes/noteRules'
import { useSettings } from '@/features/settings/useSettings'
import { useEditorSession } from '@/hooks/useEditorSession'
import { cn } from '@/lib/utils'
import { formatFull, formatRelative } from '@/utils/date'
import { caretPosition } from '@/utils/text'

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
  const { settings } = useSettings()
  const { wordWrap, fontSize, showStatusBar } = settings.preferences
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState<CaretInfo>({ line: 1, column: 1, length: 0 })

  const { handle, onInput } = useEditorSession({
    note: activeNote,
    textareaRef,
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

  // Status bar: recomputed at most once per frame.
  const frame = useRef(0)
  const updateCaret = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      const textarea = textareaRef.current
      if (!textarea) return
      const { line, column } = caretPosition(textarea.value, textarea.selectionStart)
      setCaret({ line, column, length: textarea.value.length })
    })
  }, [])

  useEffect(() => {
    updateCaret()
    const onSelectionChange = () => {
      if (document.activeElement === textareaRef.current) updateCaret()
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [updateCaret, activeNote?.id])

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
              {toFileName(activeNote.title)}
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

      {findOpen && <FindBar textareaRef={textareaRef} onClose={() => setFindOpen(false)} />}

      <textarea
        ref={textareaRef}
        className={cn(
          'editor-surface min-h-0 flex-1 resize-none bg-editor px-4 py-3 font-mono leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70 md:px-6',
          wordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto',
        )}
        style={{ fontSize: `${fontSize}px`, tabSize: 4 }}
        wrap={wordWrap ? 'soft' : 'off'}
        spellCheck={false}
        autoCapitalize="sentences"
        autoComplete="off"
        autoFocus={!isMobile}
        readOnly={!ready}
        aria-label={activeNote ? `Conteúdo de ${activeNote.title}` : 'Nova anotação'}
        placeholder={activeNote ? undefined : 'Comece a escrever…'}
        onInput={() => {
          onInput()
          updateCaret()
        }}
        onBlur={() => void saveNow()}
        onKeyDown={(e) => {
          // Tab inserts a tab character, as in Notepad. Esc releases focus for keyboard users.
          if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault()
            document.execCommand('insertText', false, '\t')
          } else if (e.key === 'Escape') {
            e.currentTarget.blur()
          }
        }}
      />

      {showStatusBar && <StatusBar caret={caret} fontSize={fontSize} wordWrap={wordWrap} />}
    </section>
  )
}
