import { backspace, enter, shiftItems, type TextEdit } from './listEditing'
import { insertIntoTextarea } from './surface'

/** Applies a list edit to the textarea as one undoable step. */
function apply(textarea: HTMLTextAreaElement, edit: TextEdit) {
  if (edit.from !== edit.to || edit.insert) {
    textarea.setSelectionRange(edit.from, edit.to)
    insertIntoTextarea(textarea, edit.insert)
  }
  textarea.setSelectionRange(edit.selection.start, edit.selection.end)
}

/** Keys of the source mode. Lists only in Markdown notes; plain-text notes behave like Notepad. */
export function handleSourceKey(e: KeyboardEvent, textarea: HTMLTextAreaElement, { markdown }: { markdown: boolean }): void {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
  const { value, selectionStart: start, selectionEnd: end } = textarea

  let edit: TextEdit | null = null
  if (markdown && !textarea.readOnly) {
    if (e.key === 'Enter' && !e.shiftKey && start === end) edit = enter(value, start)
    else if (e.key === 'Backspace' && start === end) edit = backspace(value, start)
    else if (e.key === 'Tab') edit = shiftItems(value, start, end, e.shiftKey ? 'out' : 'in')
  }
  if (edit) {
    e.preventDefault()
    apply(textarea, edit)
  } else if (e.key === 'Tab' && !e.shiftKey) {
    // Tab inserts a tab character, as in Notepad. Esc releases focus for keyboard users.
    e.preventDefault()
    insertIntoTextarea(textarea, '\t')
  } else if (e.key === 'Escape') textarea.blur()
}
