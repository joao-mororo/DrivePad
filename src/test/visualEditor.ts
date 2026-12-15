import './dom'
import { EditorView, runScopeHandlers } from '@codemirror/view'
import { createVisualSurface, type VisualCallbacks } from '@/editor/visual/visualSurface'

/** A mounted visual editor driven like a user would. `|` marks the caret, or both ends of the selection. */
export function mountVisual(marked = '|', callbacks: VisualCallbacks = {}) {
  const surface = createVisualSurface(document.body.appendChild(document.createElement('div')), { label: 'Nota', placeholder: '', readOnly: false, wordWrap: true }, callbacks)
  const { view } = surface
  // `¦` stands for a real `|` of the document (tables).
  const real = (text: string) => text.replace(/¦/g, '|')
  const start = marked.indexOf('|')
  const second = marked.indexOf('|', start + 1)
  const text = real(marked.replace(/\|/g, ''))
  surface.load(text, start === -1 ? undefined : { start, end: second === -1 ? start : second - 1, scrollTop: 0 })

  const editor = {
    surface,
    view,
    get text() {
      return surface.getText()
    },
    /** Source with the caret/selection marked; document pipes shown as `¦`. */
    get marked() {
      const { from, to } = view.state.selection.main
      const show = (a: number, b?: number) => view.state.sliceDoc(a, b).replace(/\|/g, '¦')
      return from === to ? `${show(0, from)}|${show(from)}` : `${show(0, from)}|${show(from, to)}|${show(to)}`
    },
    /** What is drawn: the text of each line on screen. */
    get shown() {
      return [...view.contentDOM.querySelectorAll('.cm-line')].map((l) => l.textContent)
    },
    lines: () => [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')],
    $: (selector: string) => [...view.contentDOM.querySelectorAll<HTMLElement>(selector)],
    key(key: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) {
      const codes: Record<string, number> = { Enter: 13, Backspace: 8, Delete: 46, Tab: 9, ArrowLeft: 37, ArrowRight: 39, ArrowDown: 40, Home: 36, Escape: 27 }
      const event = new KeyboardEvent('keydown', {
        key,
        keyCode: codes[key] ?? key.toUpperCase().charCodeAt(0),
        ctrlKey: mods.ctrl,
        shiftKey: mods.shift,
        altKey: mods.alt,
        bubbles: true,
        cancelable: true,
      })
      return runScopeHandlers(view, event, 'editor')
    },
    /** Types character by character, as the browser reports it. */
    type(typed: string) {
      for (const ch of real(typed)) {
        if (ch === '\n') {
          editor.key('Enter')
          continue
        }
        const { from, to } = view.state.selection.main
        const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: 'input.type', scrollIntoView: true })
        if (!view.state.facet(EditorView.inputHandler).some((handler) => handler(view, from, to, ch, insert))) view.dispatch(insert())
      }
    },
    paste(pasted: string) {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.assign(event, { clipboardData: { getData: (type: string) => (type === 'text/plain' ? real(pasted) : ''), files: [] } })
      view.contentDOM.dispatchEvent(event)
    },
    copy() {
      let data = ''
      const event = new Event('copy', { bubbles: true, cancelable: true })
      Object.assign(event, { clipboardData: { clearData() {}, setData: (type: string, value: string) => type === 'text/plain' && (data = value) } })
      view.contentDOM.dispatchEvent(event)
      return data
    },
    destroy: () => surface.destroy(),
  }
  return editor
}
