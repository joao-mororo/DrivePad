import { WidgetType, type EditorView } from '@codemirror/view'
import { safeImage } from './links'

/** Widgets are built with DOM APIs and `textContent` only: nothing from the document is ever parsed as HTML. */

export class BulletWidget extends WidgetType {
  readonly label: string
  constructor(label: string) {
    super()
    this.label = label
  }
  eq(other: BulletWidget) {
    return other.label === this.label
  }
  toDOM() {
    const el = document.createElement('span')
    el.className = 'md-marker'
    el.textContent = this.label
    return el
  }
}

export class TaskWidget extends WidgetType {
  readonly done: boolean
  constructor(done: boolean) {
    super()
    this.done = done
  }
  eq(other: TaskWidget) {
    return other.done === this.done
  }
  toDOM(view: EditorView) {
    const el = document.createElement('span')
    el.className = 'md-marker md-task'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = this.done
    box.tabIndex = -1
    box.setAttribute('aria-label', this.done ? 'Tarefa concluída' : 'Tarefa pendente')
    // Keeps the caret (and the phone keyboard) where it is.
    box.addEventListener('mousedown', (e) => e.preventDefault())
    box.addEventListener('click', (e) => {
      e.preventDefault()
      toggleTaskAt(view, view.posAtDOM(el))
    })
    el.append(box)
    return el
  }
  ignoreEvent() {
    return true
  }
}

/** Checks or unchecks the task of the line: changes exactly one character of the source. */
export function toggleTaskAt(view: EditorView, pos: number): boolean {
  if (view.state.readOnly) return false
  const line = view.state.doc.lineAt(pos)
  const m = /^((?:[ \t]*>[ ]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])\]/.exec(line.text)
  if (!m) return false
  const at = line.from + m[1].length
  view.dispatch({ changes: { from: at, to: at + 1, insert: m[2] === ' ' ? 'x' : ' ' }, userEvent: 'input.task' })
  return true
}

/** Gives an empty table cell something to be drawn around. */
export class EmptyCellWidget extends WidgetType {
  readonly index: number
  constructor(index: number) {
    super()
    this.index = index
  }
  eq(other: EmptyCellWidget) {
    return other.index === this.index
  }
  toDOM() {
    const el = document.createElement('span')
    el.className = 'md-empty-cell'
    return el
  }
  ignoreEvent() {
    return false
  }
}

export class RuleWidget extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const el = document.createElement('span')
    el.className = 'md-rule'
    return el
  }
  ignoreEvent() {
    return false
  }
}

export class ImageWidget extends WidgetType {
  readonly url: string
  readonly alt: string
  constructor(url: string, alt: string) {
    super()
    this.url = url
    this.alt = alt
  }
  eq(other: ImageWidget) {
    return other.url === this.url && other.alt === this.alt
  }
  toDOM(view: EditorView) {
    const el = document.createElement('span')
    el.className = 'md-image'
    const label = () => {
      el.classList.add('md-image-missing')
      el.textContent = `🖼 ${this.alt || 'Imagem'}`
      el.title = this.url.slice(0, 200)
    }
    const src = safeImage(this.url)
    if (!src) {
      label()
      return el
    }
    const img = document.createElement('img')
    img.alt = this.alt
    img.loading = 'lazy'
    img.referrerPolicy = 'no-referrer'
    img.draggable = false
    img.addEventListener('load', () => view.requestMeasure())
    img.addEventListener('error', () => {
      label() // offline, or gone
      view.requestMeasure()
    })
    img.src = src
    el.append(img)
    return el
  }
  ignoreEvent() {
    return false
  }
}
