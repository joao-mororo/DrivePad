import { syntaxTree } from '@codemirror/language'
import { EditorSelection, Prec, StateEffect, StateField, type EditorState, type SelectionRange, type Extension, type Range, type Transaction } from '@codemirror/state'
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type Command, type DecorationSet } from '@codemirror/view'
import { cachedDiagram, cleanSvg, renderDiagram, type DiagramResult, type DiagramTheme } from './mermaidRender'

/**
 * Mermaid diagrams in visual mode. A ```mermaid block is drawn as its diagram; as soon as the caret (or one end of a
 * selection) is in it, its code is shown again as an ordinary code block, with the diagram below it, redrawn as the
 * code changes. A selection that takes in the whole block selects the diagram as one piece, which Backspace and Delete
 * remove at once. Only the drawing changes: the text is never touched, so saving, sync and the Markdown mode see exactly
 * what was typed.
 */

export interface DiagramBlock {
  /** Stays the same while the block is edited, so the last good drawing stays with it. */
  key: number
  /** Start of the opening fence's line. */
  from: number
  /** End of the closing fence's line. */
  to: number
  /** The code between the fences. */
  bodyFrom: number
  bodyTo: number
  code: string
}

let nextKey = 0

/**
 * Closed ```mermaid blocks with some code. Only blocks at the top level: inside a quote or a list item the lines also
 * hold the quote and list marks, which a drawing in their place would hide.
 */
function findBlocks(state: EditorState): Omit<DiagramBlock, 'key'>[] {
  const { doc } = state
  const blocks: Omit<DiagramBlock, 'key'>[] = []
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== 'FencedCode') continue
    const info = node.getChild('CodeInfo')
    if (!info || state.sliceDoc(info.from, info.to).trim().split(/\s/)[0].toLowerCase() !== 'mermaid') continue
    const marks = node.getChildren('CodeMark')
    if (marks.length < 2) continue
    const open = doc.lineAt(node.from)
    const close = doc.lineAt(marks[marks.length - 1].from)
    if (close.number <= open.number + 1) continue
    const bodyFrom = open.to + 1
    const bodyTo = close.from - 1
    const code = state.sliceDoc(bodyFrom, bodyTo)
    if (!code.trim()) continue
    blocks.push({ from: open.from, to: close.to, bodyFrom, bodyTo, code })
  }
  return blocks
}

/** Gives each block the key of the block it was before the change. */
function keep(found: Omit<DiagramBlock, 'key'>[], previous: readonly DiagramBlock[], tr: Transaction | null): DiagramBlock[] {
  let i = 0
  return found.map((block) => {
    if (tr) {
      while (i < previous.length) {
        const old = previous[i]
        const from = tr.changes.mapPos(old.from, 1)
        const to = tr.changes.mapPos(old.to, -1)
        if (to < block.from) {
          i++
          continue
        }
        if (from <= block.to) {
          i++
          return { ...block, key: old.key }
        }
        break
      }
    }
    return { ...block, key: nextKey++ }
  })
}

/** One end of a selection is in the block: its code is shown. */
/** A selection that takes in the whole block: the diagram is selected as one piece, its code stays hidden. */
const covers = (r: SelectionRange, block: DiagramBlock) => !r.empty && r.from <= block.from && r.to >= block.to

/**
 * The caret in the block, or one end of a selection strictly inside it. An end on its edge does not count: a selection
 * dragged with the mouse stops there when it passes over the diagram, which would otherwise change size under it.
 */
function editing(state: EditorState, block: DiagramBlock): boolean {
  const inside = (pos: number) => pos > block.from && pos < block.to
  return state.selection.ranges.some((r) =>
    covers(r, block) ? false : r.empty ? r.head >= block.from && r.head <= block.to : inside(r.anchor) || inside(r.head),
  )
}

/** The whole block is inside the selection. */
function selected(state: EditorState, block: DiagramBlock): boolean {
  return state.selection.ranges.some((r) => covers(r, block))
}

const currentTheme = (): DiagramTheme => (typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light')

export const setDiagramTheme = StateEffect.define<DiagramTheme>()
/** The connection is back: what could not be downloaded is tried again. */
export const retryDiagrams = StateEffect.define<null>()

interface Diagrams {
  blocks: readonly DiagramBlock[]
  theme: DiagramTheme
  /** Goes up with each retry, so that every drawing is asked for again. */
  attempt: number
  decorations: DecorationSet
}

function decorate(state: EditorState, blocks: readonly DiagramBlock[], theme: DiagramTheme, attempt: number): DecorationSet {
  const ranges: Range<Decoration>[] = []
  for (const block of blocks) {
    if (editing(state, block)) {
      ranges.push(Decoration.widget({ widget: new DiagramWidget(block.key, block.code, theme, attempt, 'preview', false), block: true, side: 1 }).range(block.to))
    } else {
      ranges.push(Decoration.replace({ widget: new DiagramWidget(block.key, block.code, theme, attempt, 'diagram', selected(state, block)), block: true }).range(block.from, block.to))
    }
  }
  return Decoration.set(ranges)
}

export const diagramField = StateField.define<Diagrams>({
  create(state) {
    const blocks = keep(findBlocks(state), [], null)
    const theme = currentTheme()
    return { blocks, theme, attempt: 0, decorations: decorate(state, blocks, theme, 0) }
  },
  update(value, tr) {
    let { blocks, theme, attempt } = value
    for (const e of tr.effects) {
      if (e.is(setDiagramTheme)) theme = e.value
      if (e.is(retryDiagrams)) attempt++
    }
    const parsed = syntaxTree(tr.startState) !== syntaxTree(tr.state)
    if (tr.docChanged || parsed) blocks = keep(findBlocks(tr.state), value.blocks, tr)
    if (blocks === value.blocks && theme === value.theme && attempt === value.attempt && !tr.selection) return value
    return { blocks, theme, attempt, decorations: decorate(tr.state, blocks, theme, attempt) }
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
})

/** The diagram blocks of the document, as far as it has been read. */
export const diagramBlocks = (state: EditorState): readonly DiagramBlock[] => state.field(diagramField, false)?.blocks ?? []

const blockAt = (state: EditorState, pos: number) => diagramBlocks(state).find((b) => b.from <= pos && pos <= b.to)

/** Shows the code of a drawn diagram, the caret at its start. Nothing in the text changes. */
export function editDiagram(view: EditorView, pos: number, at: 'start' | 'end' = 'start'): boolean {
  const block = blockAt(view.state, pos)
  if (!block) return false
  view.dispatch({ selection: EditorSelection.cursor(at === 'start' ? block.bodyFrom : block.bodyTo), scrollIntoView: true, userEvent: 'select' })
  return true
}

/** The drawn diagram that is exactly the selection, if any. */
function selectedBlock(state: EditorState): DiagramBlock | undefined {
  const range = state.selection.main
  if (range.empty || state.selection.ranges.length > 1) return undefined
  return diagramBlocks(state).find((b) => b.from === range.from && b.to === range.to)
}

/** Removes a selected diagram with its line, so that no empty line is left in its place (nor two around it). */
function deleteBlock(view: EditorView, block: DiagramBlock) {
  const { doc } = view.state
  let from = block.from
  let to = block.to
  if (to < doc.length) to++
  else if (from > 0) from--
  // Blank lines on both sides: one of them goes too.
  if (from > 0 && to < doc.length && doc.lineAt(from - 1).length === 0 && doc.lineAt(to).length === 0) from--
  view.dispatch({ changes: { from, to }, selection: EditorSelection.cursor(from), scrollIntoView: true, userEvent: 'delete.selection' })
}

/**
 * Backspace/Delete next to a drawn diagram select it (instead of joining a line to its fence); pressed again, the
 * diagram goes, the whole block at once.
 */
function nextTo(side: 'before' | 'after'): Command {
  return (view) => {
    const { state } = view
    const whole = selectedBlock(state)
    if (whole) {
      deleteBlock(view, whole)
      return true
    }
    const range = state.selection.main
    if (!range.empty || state.selection.ranges.length > 1) return false
    const line = state.doc.lineAt(range.head)
    const block = diagramBlocks(state).find((b) => (side === 'after' ? b.to + 1 === line.from && range.head === line.from : b.from - 1 === line.to && range.head === line.to))
    if (!block || editing(state, block)) return false
    view.dispatch({ selection: EditorSelection.range(block.from, block.to), scrollIntoView: true, userEvent: 'select' })
    return true
  }
}

/** With a diagram selected, the arrows leave it on the side they point to, without showing its code. */
function leave(forward: boolean): Command {
  return (view) => {
    const block = selectedBlock(view.state)
    if (!block) return false
    const { length } = view.state.doc
    const pos = forward ? (block.to < length ? block.to + 1 : block.to) : block.from > 0 ? block.from - 1 : block.from
    view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true, userEvent: 'select' })
    return true
  }
}

/** Up and down arrows go into the code of a drawn diagram, as into any other text, instead of passing over it. */
function vertical(forward: boolean): Command {
  return (view) => {
    const { state } = view
    const range = state.selection.main
    if (!range.empty || state.selection.ranges.length > 1) return false
    const target = view.moveVertically(range, forward).head
    const block = diagramBlocks(state).find((b) =>
      forward ? range.head < b.from && target >= b.from : range.head > b.to && target <= b.to,
    )
    if (!block || editing(state, block)) return false
    view.dispatch({ selection: EditorSelection.cursor(forward ? block.bodyFrom : state.doc.lineAt(block.bodyTo).from), scrollIntoView: true, userEvent: 'select' })
    return true
  }
}

// ---- Drawing

/** Height of each diagram when last drawn, so that the page does not jump while it is drawn again. */
const heights = new Map<number, number>()
/** The last drawing of each block that worked: a mistake in the code does not take it away. */
const lastGood = new Map<number, string>()
const LAST_GOOD_SIZE = 200

function rememberGood(key: number, svg: string) {
  lastGood.delete(key)
  lastGood.set(key, svg)
  if (lastGood.size > LAST_GOOD_SIZE) lastGood.delete(lastGood.keys().next().value!)
}

/** Waiting time before the diagram under code being typed is drawn again. */
export const PREVIEW_DELAY_MS = 300

interface Drawn {
  view: EditorView
  widget: DiagramWidget
  timer: ReturnType<typeof setTimeout> | undefined
  /** The svg currently in the figure. */
  shown: string | null
}
const drawn = new WeakMap<HTMLElement, Drawn>()

class DiagramWidget extends WidgetType {
  readonly key: number
  readonly code: string
  readonly theme: DiagramTheme
  readonly attempt: number
  readonly mode: 'diagram' | 'preview'
  readonly isSelected: boolean
  constructor(key: number, code: string, theme: DiagramTheme, attempt: number, mode: 'diagram' | 'preview', isSelected: boolean) {
    super()
    this.key = key
    this.code = code
    this.theme = theme
    this.attempt = attempt
    this.mode = mode
    this.isSelected = isSelected
  }

  eq(other: DiagramWidget) {
    return other.key === this.key && other.code === this.code && other.theme === this.theme && other.attempt === this.attempt && other.mode === this.mode && other.isSelected === this.isSelected
  }

  get estimatedHeight() {
    return heights.get(this.key) ?? 160
  }

  toDOM(view: EditorView) {
    const dom = document.createElement('div')
    dom.className = 'md-diagram'
    const figure = dom.appendChild(document.createElement('div'))
    figure.className = 'md-diagram-figure'
    figure.setAttribute('role', 'img')
    const status = dom.appendChild(document.createElement('div'))
    status.className = 'md-diagram-status'
    status.setAttribute('aria-live', 'polite')
    dom.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return
      // The click is the editor's to handle: the caret goes into the code, the text stays as it is.
      event.preventDefault()
      const state = drawn.get(dom)
      if (!state || state.widget.mode !== 'diagram') return
      view.focus()
      editDiagram(view, view.posAtDOM(dom))
    })
    drawn.set(dom, { view, widget: this, timer: undefined, shown: null })
    this.paint(dom, true)
    return dom
  }

  updateDOM(dom: HTMLElement, view: EditorView) {
    const state = drawn.get(dom)
    if (!state || state.widget.mode !== this.mode || state.widget.key !== this.key) return false
    state.view = view
    state.widget = this
    this.paint(dom, false)
    return true
  }

  destroy(dom: HTMLElement) {
    const state = drawn.get(dom)
    if (state?.timer) clearTimeout(state.timer)
  }

  ignoreEvent() {
    return true
  }

  private paint(dom: HTMLElement, fresh: boolean) {
    const state = drawn.get(dom)!
    dom.classList.toggle('md-diagram-preview', this.mode === 'preview')
    dom.classList.toggle('md-diagram-selected', this.isSelected)
    dom.title = this.mode === 'diagram' ? 'Clique para editar o diagrama' : ''
    const figure = dom.querySelector<HTMLElement>('.md-diagram-figure')!
    figure.setAttribute('aria-label', this.mode === 'diagram' ? 'Diagrama Mermaid' : 'Prévia do diagrama Mermaid')

    const known = cachedDiagram(this.code, this.theme)
    if (known) return this.show(dom, known)
    // While nothing better is known: the last drawing that worked.
    const previous = lastGood.get(this.key)
    if (previous && state.shown === null) this.showSvg(dom, previous)
    if (state.shown === null) this.setStatus(dom, 'Desenhando o diagrama…', 'loading')

    if (state.timer) clearTimeout(state.timer)
    const delay = this.mode === 'preview' && !fresh ? PREVIEW_DELAY_MS : 0
    const run = () => {
      state.timer = undefined
      void renderDiagram(this.code, this.theme).then((result) => {
        // Only if the block still asks for this code.
        if (drawn.get(dom)?.widget !== this) return
        this.show(dom, result)
      })
    }
    if (delay) state.timer = setTimeout(run, delay)
    else run()
  }

  private show(dom: HTMLElement, result: DiagramResult) {
    if ('svg' in result) {
      this.showSvg(dom, result.svg)
      rememberGood(this.key, result.svg)
      this.setStatus(dom, '', null)
    } else {
      const state = drawn.get(dom)!
      if (state.shown === null) {
        const previous = lastGood.get(this.key)
        if (previous) this.showSvg(dom, previous)
      }
      this.setStatus(dom, result.error, 'offline' in result && result.offline ? 'offline' : 'error')
    }
  }

  private showSvg(dom: HTMLElement, svg: string) {
    const state = drawn.get(dom)!
    if (state.shown === svg) return
    state.shown = svg
    dom.querySelector('.md-diagram-figure')!.replaceChildren(cleanSvg(svg))
    this.measured(dom)
  }

  private setStatus(dom: HTMLElement, text: string, kind: 'loading' | 'error' | 'offline' | null) {
    const status = dom.querySelector<HTMLElement>('.md-diagram-status')!
    status.textContent = text
    status.dataset.kind = kind ?? ''
    status.hidden = !kind
    this.measured(dom)
  }

  private measured(dom: HTMLElement) {
    const state = drawn.get(dom)!
    state.view.requestMeasure({
      read: () => dom.getBoundingClientRect().height,
      write: (height) => {
        if (height > 0) heights.set(this.key, height)
      },
    })
  }
}

/** Follows the app's light/dark theme, and tries again what could not be downloaded once the connection is back. */
const followPage = ViewPlugin.fromClass(
  class {
    observer: MutationObserver | null = null
    online: () => void
    constructor(view: EditorView) {
      this.online = () => {
        if (view.state.field(diagramField).blocks.length) view.dispatch({ effects: retryDiagrams.of(null) })
      }
      window.addEventListener('online', this.online)
      if (typeof MutationObserver === 'undefined') return
      this.observer = new MutationObserver(() => {
        const theme = currentTheme()
        if (view.state.field(diagramField).theme !== theme) view.dispatch({ effects: setDiagramTheme.of(theme) })
      })
      this.observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    }
    destroy() {
      this.observer?.disconnect()
      window.removeEventListener('online', this.online)
    }
  },
)

export const mermaidDiagrams: Extension = [
  diagramField,
  followPage,
  Prec.high(
    keymap.of([
      { key: 'Backspace', run: nextTo('after') },
      { key: 'Delete', run: nextTo('before') },
      { key: 'ArrowDown', run: (view) => leave(true)(view) || vertical(true)(view) },
      { key: 'ArrowUp', run: (view) => leave(false)(view) || vertical(false)(view) },
      { key: 'ArrowRight', run: leave(true) },
      { key: 'ArrowLeft', run: leave(false) },
    ]),
  ),
]
