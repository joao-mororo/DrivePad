/**
 * Editing commands for the native textarea that keep its undo history.
 * `document.execCommand` is deprecated but still the only way to drive the
 * browser's own undo stack (see docs/ARCHITECTURE.md §6).
 */

function focused(textarea: HTMLTextAreaElement | null): textarea is HTMLTextAreaElement {
  if (!textarea) return false
  textarea.focus()
  return true
}

export function undo(textarea: HTMLTextAreaElement | null) {
  if (focused(textarea)) document.execCommand('undo')
}

export function redo(textarea: HTMLTextAreaElement | null) {
  if (focused(textarea)) document.execCommand('redo')
}

export function selectAll(textarea: HTMLTextAreaElement | null) {
  if (focused(textarea)) textarea.select()
}

/** Inserts text at the caret as if typed (undoable, fires `input`). */
export function insertText(textarea: HTMLTextAreaElement | null, text: string) {
  if (!focused(textarea)) return
  if (!document.execCommand('insertText', false, text)) {
    textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  }
}

export async function cut(textarea: HTMLTextAreaElement | null) {
  if (!focused(textarea)) return
  const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
  if (!selected) return
  await navigator.clipboard.writeText(selected)
  insertText(textarea, '')
}

export async function copy(textarea: HTMLTextAreaElement | null) {
  if (!focused(textarea)) return
  const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
  if (selected) await navigator.clipboard.writeText(selected)
}

export async function paste(textarea: HTMLTextAreaElement | null) {
  if (!focused(textarea)) return
  const text = await navigator.clipboard.readText()
  if (text) insertText(textarea, text)
}

/** Selects a range and scrolls it into view without leaving focus on the textarea. */
export function revealRange(textarea: HTMLTextAreaElement, start: number, end: number) {
  const active = document.activeElement as HTMLElement | null
  textarea.focus({ preventScroll: true })
  textarea.setSelectionRange(start, end)
  // Re-focusing after a selection change makes browsers scroll the caret into view.
  textarea.blur()
  textarea.focus()
  if (active && active !== textarea) active.focus({ preventScroll: true })
}
