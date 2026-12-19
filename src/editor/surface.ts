import { caretPosition } from '@/utils/text'

export interface CaretInfo {
  line: number
  column: number
  length: number
}

/**
 * What the rest of the app needs from an editor, whatever the editing mode.
 * Text is always the document's source, with `\n` line breaks: the session
 * (autosave, conflicts), the menus, the shortcuts and the find bar only talk
 * to this interface and never know which mode is active.
 */
export interface EditorSurface {
  readonly kind: 'source' | 'visual'
  getText(): string
  /** Opens a document: the undo history starts over. */
  load(text: string, view?: { start: number; end: number; scrollTop: number | null }): void
  /** The document changed elsewhere (sync, another tab): keeps caret and scroll. */
  replaceText(text: string): void
  getSelection(): { start: number; end: number }
  getScrollTop(): number
  getCaret(): CaretInfo
  focus(): void
  contains(target: EventTarget | null): boolean
  undo(): void
  redo(): void
  selectAll(): void
  /** Inserts text at the caret as if typed (undoable); at `at` instead, if given (where something was dropped). */
  insertText(text: string, at?: number): void
  /** Where in the text a point of the screen is; null when the editor cannot tell (the textarea). */
  positionAt(x: number, y: number): number | null
  /** Selects a range and scrolls it into view without leaving focus on the editor. */
  revealRange(start: number, end: number): void
  /** Called after every change of the text, by the user or not. Returns the unsubscribe function. */
  onTextChange(listener: () => void): () => void
}

/** Replaces the selection as if typed: undoable, and fires `input`. */
export function insertIntoTextarea(textarea: HTMLTextAreaElement, text: string) {
  textarea.focus()
  if (!document.execCommand?.(text ? 'insertText' : 'delete', false, text)) {
    textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  }
}

/**
 * Plain source editing on the native textarea. `document.execCommand` is
 * deprecated but still the only way to drive the browser's own undo stack
 * (docs/ARCHITECTURE.md §6).
 */
export function createTextareaSurface(textarea: HTMLTextAreaElement): EditorSurface {
  const length = () => textarea.value.length
  // Elements forget their scroll position when removed, which is when it is asked for.
  let lastScrollTop = 0
  textarea.addEventListener('scroll', () => (lastScrollTop = textarea.scrollTop), { passive: true })
  const setSelection = (start: number, end: number) =>
    textarea.setSelectionRange(Math.min(start, length()), Math.min(end, length()))

  return {
    kind: 'source',
    getText: () => textarea.value,
    load(text, view) {
      textarea.value = text
      setSelection(view?.start ?? 0, view?.end ?? 0)
      if (view && view.scrollTop === null) {
        // Coming from the other mode: pixel positions do not match, show the caret instead.
        const { line } = caretPosition(text, view.start)
        textarea.scrollTop = (textarea.scrollHeight * (line - 1)) / Math.max(1, text.split('\n').length) - textarea.clientHeight / 3
      } else textarea.scrollTop = view?.scrollTop ?? 0
    },
    replaceText(text) {
      const { selectionStart, selectionEnd, scrollTop } = textarea
      textarea.value = text
      setSelection(selectionStart, selectionEnd)
      textarea.scrollTop = scrollTop
    },
    getSelection: () => ({ start: textarea.selectionStart, end: textarea.selectionEnd }),
    getScrollTop: () => lastScrollTop,
    getCaret: () => ({ ...caretPosition(textarea.value, textarea.selectionStart), length: length() }),
    focus: () => textarea.focus(),
    contains: (target) => target === textarea,
    undo() {
      textarea.focus()
      document.execCommand('undo')
    },
    redo() {
      textarea.focus()
      document.execCommand('redo')
    },
    selectAll() {
      textarea.focus()
      textarea.select()
    },
    insertText(text, at) {
      if (at !== undefined) setSelection(at, at)
      insertIntoTextarea(textarea, text)
    },
    positionAt: () => null,
    revealRange(start, end) {
      const active = document.activeElement as HTMLElement | null
      textarea.focus({ preventScroll: true })
      textarea.setSelectionRange(start, end)
      // Re-focusing after a selection change makes browsers scroll the caret into view.
      textarea.blur()
      textarea.focus()
      if (active && active !== textarea) active.focus({ preventScroll: true })
    },
    onTextChange(listener) {
      textarea.addEventListener('input', listener)
      return () => textarea.removeEventListener('input', listener)
    },
  }
}
