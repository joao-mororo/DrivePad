import { useCallback } from 'react'
import { handleSourceKey } from '@/editor/sourceKeys'
import { createTextareaSurface, type EditorSurface } from '@/editor/surface'
import { cn } from '@/lib/utils'

export interface EditorViewProps {
  label: string
  placeholder: string
  readOnly: boolean
  wordWrap: boolean
  fontSize: number
  /** Receives the editor once it exists, and null when it goes away. Must be stable. */
  onSurface(surface: EditorSurface | null): void
  onBlur(): void
}

/** The document's source in the native textarea: plain-text notes, and Markdown notes in the traditional mode. */
export function SourceEditor({
  label,
  placeholder,
  readOnly,
  wordWrap,
  fontSize,
  onSurface,
  onBlur,
  markdown,
  autoFocus,
  loadingVisual,
}: EditorViewProps & { markdown: boolean; autoFocus: boolean; loadingVisual: boolean }) {
  const attach = useCallback(
    (textarea: HTMLTextAreaElement | null) => {
      if (!textarea) return
      const surface = createTextareaSurface(textarea)
      onSurface(surface)
      return () => onSurface(null)
    },
    [onSurface],
  )
  return (
    <textarea
      ref={attach}
      className={cn(
        'editor-surface min-h-0 flex-1 resize-none bg-editor px-4 py-3 font-mono leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70 md:px-6',
        wordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto',
        // Already usable while the visual editor loads, without flashing the source.
        loadingVisual && 'opacity-0',
      )}
      style={{ fontSize: `${fontSize}px`, tabSize: 4 }}
      wrap={wordWrap ? 'soft' : 'off'}
      spellCheck={false}
      autoCapitalize="sentences"
      autoComplete="off"
      // oxlint-disable-next-line jsx-a11y/no-autofocus
      autoFocus={autoFocus}
      readOnly={readOnly}
      aria-label={label}
      placeholder={placeholder}
      onBlur={onBlur}
      onKeyDown={(e) => {
        const textarea = e.currentTarget
        handleSourceKey(e.nativeEvent, textarea, { markdown })
      }}
    />
  )
}
