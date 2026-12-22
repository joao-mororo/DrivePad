import { redo, selectAll, undo } from '@codemirror/commands'
import { Compartment, EditorState, Prec, Transaction, type Extension } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { diff } from '../listEditing'
import type { EditorSurface } from '../surface'
import { imageActions, selectImageAt, type SelectedImage } from './assetActions'
import { caretRules, restingPlace } from './caret'
import { visualCommands } from './commands'
import { markdownDecorations, setFindMatch } from './decorations'
import { isAssetImage, linkTarget, type LinkTarget } from './format'
import { markdownLanguageSupport } from './language'
import { openLink } from './links'
import { linkTooltip } from './linkTooltip'
import { mermaidDiagrams } from './mermaid'
import { lineInfo, scan } from './scan'

export interface VisualOptions {
  label: string
  placeholder: string
  readOnly: boolean
  wordWrap: boolean
}

export interface VisualCallbacks {
  onUpdate?(view: EditorView): void
  onBlur?(): void
  onEditLink?(target: LinkTarget): void
  /** An image of DrivePad, selected: its description is to be edited, or the image itself shown. */
  onDescribeImage?(image: SelectedImage): void
  onOpenImage?(image: SelectedImage): void
}

export interface VisualSurface extends EditorSurface {
  readonly kind: 'visual'
  readonly view: EditorView
  configure(options: VisualOptions): void
  destroy(): void
}

function optionExtensions(options: VisualOptions): Extension {
  return [
    EditorState.readOnly.of(options.readOnly),
    EditorView.editable.of(!options.readOnly),
    options.wordWrap ? EditorView.lineWrapping : [],
    placeholder(options.placeholder),
    EditorView.contentAttributes.of({
      'aria-label': options.label,
      spellcheck: 'false',
      autocorrect: 'on',
      autocapitalize: 'sentences',
      translate: 'no',
    }),
  ]
}

/** Address of the link at a position, if any. */
export function linkAt(state: EditorState, pos: number): string | null {
  const { pairs, bareLinks } = scan(state, pos, pos)
  const pair = pairs.find((p) => p.kind === 'link' && p.open.from <= pos && p.close.to >= pos)
  return pair?.url ?? bareLinks.find((l) => l.from <= pos && l.to >= pos)?.url ?? null
}

/** An empty cell has no text to aim at, and its edge is also the edge of the next one: go by the cell that was clicked. */
function clickEmptyCell(view: EditorView, event: MouseEvent): boolean {
  const element = event.target instanceof Element ? event.target.closest('.md-cell') : null
  if (!element) return false
  const from = view.posAtDOM(element)
  const cell = lineInfo(view.state, from).cells.find((c) => c.from <= from && from < c.to)
  if (!cell || cell.contentTo > cell.contentFrom) return false
  event.preventDefault()
  view.focus()
  view.dispatch({ selection: { anchor: cell.contentFrom }, userEvent: 'select.pointer' })
  return true
}

/** With nothing to turn into a link, nor a link to edit, the key is left to the app (command palette). */
function editLink(view: EditorView, callbacks: VisualCallbacks): boolean {
  const target = linkTarget(view.state)
  if ((view.state.selection.main.empty && !target.existing) || isAssetImage(target)) return false
  callbacks.onEditLink?.(target)
  return true
}

/**
 * Visual mode: CodeMirror editing the Markdown source itself, drawn as
 * formatted text. There is no second document model and no conversion, so what
 * is saved is exactly what was there plus what the user changed.
 */
export function createVisualSurface(parent: HTMLElement, options: VisualOptions, callbacks: VisualCallbacks = {}): VisualSurface {
  const config = new Compartment()
  let current = options
  const listeners = new Set<() => void>()

  const extensions: Extension = [
    config.of(optionExtensions(options)),
    EditorState.tabSize.of(4),
    Prec.high(keymap.of([{ key: 'Mod-k', run: (view) => editLink(view, callbacks) }])),
    markdownLanguageSupport,
    // Before the other decorations: a drawn diagram takes the place of its whole block.
    mermaidDiagrams,
    markdownDecorations,
    caretRules,
    visualCommands,
    linkTooltip((target) => callbacks.onEditLink?.(target)),
    imageActions({ onDescribe: (image) => callbacks.onDescribeImage?.(image), onOpen: (image) => callbacks.onOpenImage?.(image) }),
    EditorView.domEventHandlers({
      blur: () => callbacks.onBlur?.(),
      mousedown(event, view) {
        // A plain click places the caret; following a link is always deliberate.
        if (event.button !== 0) return false
        if (!(event.ctrlKey || event.metaKey)) return !event.shiftKey && (selectImageAt(view, event) || clickEmptyCell(view, event))
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
        const url = pos === null ? null : linkAt(view.state, pos)
        if (!url) return false
        event.preventDefault()
        openLink(url)
        return true
      },
    }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) for (const listener of [...listeners]) listener()
      callbacks.onUpdate?.(u.view)
    }),
  ]
  const createState = (text: string, start = 0, end = start) => {
    const state = EditorState.create({ doc: text, extensions })
    const clamp = (n: number) => Math.min(n, state.doc.length)
    const anchor = start === end ? restingPlace(state, clamp(start)) : clamp(start)
    return state.update({ selection: { anchor, head: start === end ? anchor : clamp(end) } }).state
  }

  const view = new EditorView({ state: createState(''), parent })
  const getText = () => view.state.doc.toString()
  // Elements forget their scroll position when removed, which is when it is asked for.
  let lastScrollTop = 0
  view.scrollDOM.addEventListener('scroll', () => (lastScrollTop = view.scrollDOM.scrollTop), { passive: true })

  return {
    kind: 'visual',
    view,
    getText,
    load(text, position) {
      view.setState(createState(text, position?.start, position?.end))
      view.dispatch({ effects: config.reconfigure(optionExtensions(current)) })
      if (position?.scrollTop != null) {
        const { scrollTop } = position
        view.scrollDOM.scrollTop = scrollTop
        // Heights are only known once the new text has been laid out.
        view.requestMeasure({ read: () => null, write: () => void (view.scrollDOM.scrollTop = scrollTop) })
      } else if (position) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'center' }) })
      else view.scrollDOM.scrollTop = 0
    },
    replaceText(text) {
      const { from, to, insert } = diff(getText(), text, 0)
      // Only the part that differs is replaced, so the caret stays with its text. Undo keeps to what was typed here.
      const changes = view.state.changes({ from, to, insert })
      // Inside the replaced part there is nothing to follow: stay at the same distance from its start.
      const keep = (pos: number) => (pos > from && pos < to ? Math.min(pos, from + insert.length) : changes.mapPos(pos, 1))
      const { anchor, head } = view.state.selection.main
      view.dispatch({ changes, selection: { anchor: keep(anchor), head: keep(head) }, annotations: Transaction.addToHistory.of(false) })
    },
    getSelection: () => ({ start: view.state.selection.main.from, end: view.state.selection.main.to }),
    getScrollTop: () => lastScrollTop,
    getCaret() {
      const { head } = view.state.selection.main
      const line = view.state.doc.lineAt(head)
      return { line: line.number, column: head - line.from + 1, length: view.state.doc.length }
    },
    focus: () => view.focus(),
    contains: (target) => target instanceof Node && view.contentDOM.contains(target),
    undo() {
      view.focus()
      undo(view)
    },
    redo() {
      view.focus()
      redo(view)
    },
    selectAll() {
      view.focus()
      selectAll(view)
    },
    insertText(text, at) {
      view.focus()
      if (view.state.readOnly) return
      if (at === undefined) view.dispatch(view.state.replaceSelection(text), { userEvent: text ? 'input.paste' : 'delete.cut', scrollIntoView: true })
      else {
        const pos = Math.min(at, view.state.doc.length)
        view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: 'input.drop', scrollIntoView: true })
      }
    },
    positionAt: (x, y) => view.posAtCoords({ x, y }),
    revealRange(start, end) {
      view.dispatch({ selection: { anchor: start, head: end }, effects: EditorView.scrollIntoView(start, { y: 'center' }) })
      view.dispatch({ effects: setFindMatch.of({ from: start, to: end }) })
    },
    onTextChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    configure(next) {
      current = next
      view.dispatch({ effects: config.reconfigure(optionExtensions(next)) })
    },
    destroy: () => view.destroy(),
  }
}
