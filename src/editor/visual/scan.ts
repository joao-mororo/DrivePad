import { syntaxTree } from '@codemirror/language'
import { StateField, type ChangeDesc, type EditorState, type Line } from '@codemirror/state'
import { IterMode, Tree, type SyntaxNode } from '@lezer/common'
import { pendingPairs } from './pending'
import { DRAW_BUDGET_MS, treeUpTo } from './tree'

/**
 * Reads the Markdown source and says what each piece of syntax is, which
 * pieces are hidden and where the caret may rest. Decorations, caret rules and
 * commands all use this one reading, so what is seen and what is edited agree.
 */
export interface Span {
  from: number
  to: number
}

export type InlineKind = 'strong' | 'em' | 'strike' | 'code' | 'link'

/** Formatting with an opening and a closing mark; the text is between `open.to` and `close.from`. */
export interface Pair {
  kind: InlineKind
  open: Span
  close: Span
  url?: string
}

/** One piece of markup at the start of a line. */
export type PrefixPart = Span &
  (
    | { type: 'quote' | 'indent' | 'fence' }
    | { type: 'heading'; level: number }
    /** `task`: position of the character between the brackets. */
    | { type: 'list'; marker: string; task: { at: number; done: boolean } | null }
  )

export interface Cell extends Span {
  /** The visible text (caret positions go from `contentFrom` to `contentTo`). */
  contentFrom: number
  contentTo: number
}

export interface LineInfo {
  from: number
  to: number
  prefix: PrefixPart[]
  /** First and last caret positions: the markup before and after them is hidden. */
  start: number
  end: number
  quotes: number
  /** Nesting level in lists; 0 = outside. */
  listDepth: number
  /** Column where the text of the enclosing item starts. */
  itemColumn: number
  heading: number
  code: null | 'open' | 'body' | 'close' | 'indented'
  codeFirst: boolean
  codeLast: boolean
  table: null | 'header' | 'row'
  cells: Cell[]
  /** Shown as written (front matter). */
  raw: boolean
  /** Pure markup, joined to the line before (`HiddenLine`). */
  hidden: boolean
}

export type Atom = Span & ({ type: 'image'; url: string; alt: string } | { type: 'rule' } | { type: 'escape' })

export interface Scan {
  lines: LineInfo[]
  pairs: Pair[]
  atoms: Atom[]
  /** Addresses written without brackets. */
  bareLinks: (Span & { url: string })[]
  raw: Span[]
}

/** Markup lines that have no line of their own on screen: they are hidden together with the line break before them. */
export interface HiddenLine extends Span {
  kind: 'table' | 'setext' | 'fence'
}

export interface Structure {
  /** In document order. */
  hidden: HiddenLine[]
  /** End of a YAML block at the top of the document (0 = none). It is shown as it is. */
  frontMatter: number
}

function frontMatterEnd(state: EditorState): number {
  if (state.doc.lines < 3 || state.doc.line(1).text !== '---' || !/^[\w-]+:/.test(state.doc.line(2).text)) return 0
  for (let n = 3; n <= Math.min(state.doc.lines, 60); n++) {
    const line = state.doc.line(n)
    if (line.text === '---' || line.text === '...') return line.to
  }
  return 0
}

const MODE = IterMode.IgnoreMounts | IterMode.IgnoreOverlays
const CONTAINERS = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem'])

/**
 * Hidden lines of one block of the document, relative to its start. The parser
 * keeps the same object for a block that did not change, so after an edit only
 * the blocks around it are read again.
 */
const blockCache = new WeakMap<Tree, readonly HiddenLine[]>()

function readBlock(state: EditorState, block: Tree, at: number): readonly HiddenLine[] {
  const cached = blockCache.get(block)
  if (cached) return cached
  const { doc } = state
  const hidden: HiddenLine[] = []
  const hideLine = (pos: number, kind: HiddenLine['kind']) => {
    const line = doc.lineAt(at + pos)
    if (line.number > 1) hidden.push({ from: line.from - 1 - at, to: line.to - at, kind })
  }
  block.iterate({
    mode: MODE,
    enter(node) {
      if (CONTAINERS.has(node.name)) return true
      if (node.name === 'Table') {
        const row = node.node.getChild('TableDelimiter')
        if (row) hideLine(row.from, 'table')
      } else if (node.name.startsWith('SetextHeading')) {
        const mark = node.node.getChild('HeaderMark')
        // A single `-` or `=` is most likely the start of something else being typed.
        if (mark && mark.to - mark.from > 1) hideLine(mark.from, 'setext')
      } else if (node.name === 'FencedCode') {
        const marks = node.node.getChildren('CodeMark')
        const close = marks[marks.length - 1]
        // An empty block keeps its last line, or there would be nowhere to write.
        if (marks.length > 1 && doc.lineAt(at + close.from).number > doc.lineAt(at + node.from).number + 1) hideLine(close.from, 'fence')
      }
      return false
    },
  })
  blockCache.set(block, hidden)
  return hidden
}

/** Text after the caret that is read along with it: about what fits on a screen. */
const SCREEN = 5000

function readStructure(state: EditorState, previous?: Structure, changes?: ChangeDesc): Structure {
  const tree = treeUpTo(state, state.selection.main.head + SCREEN)
  const frontMatter = frontMatterEnd(state)
  const hidden: HiddenLine[] = []
  const walk = (parent: Tree, offset: number) => {
    for (let i = 0; i < parent.children.length; i++) {
      const child = parent.children[i]
      if (!(child instanceof Tree)) continue
      const at = offset + parent.positions[i]
      if (child.type.isAnonymous) walk(child, at)
      else for (const h of readBlock(state, child, at)) if (at + h.from >= frontMatter) hidden.push({ from: at + h.from, to: at + h.to, kind: h.kind })
    }
  }
  walk(tree, 0)
  // Further down the parser has not arrived yet: what was known there still holds until it does.
  if (previous && tree.length < state.doc.length) {
    for (const h of previous.hidden) {
      const from = changes ? changes.mapPos(h.from, 1) : h.from
      const to = changes ? changes.mapPos(h.to, -1) : h.to
      if (from >= tree.length && to > from) hidden.push({ from, to, kind: h.kind })
    }
  }
  return { hidden, frontMatter }
}

export const structureField = StateField.define<Structure>({
  create: (state) => readStructure(state),
  update(value, tr) {
    if (tr.docChanged) return readStructure(tr.state, value, tr.changes)
    return syntaxTree(tr.startState) !== syntaxTree(tr.state) ? readStructure(tr.state, value) : value
  },
})

const structureOf = (state: EditorState) => state.field(structureField, false) ?? readStructure(state)

/** The hidden markup line right after this one, if any. */
export function hiddenAfter(state: EditorState, lineTo: number): HiddenLine | null {
  return hiddenFrom(structureOf(state), lineTo)
}

function hiddenFrom({ hidden }: Structure, from: number): HiddenLine | null {
  let low = 0
  let high = hidden.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (hidden[middle].from < from) low = middle + 1
    else high = middle
  }
  return hidden[low]?.from === from ? hidden[low] : null
}

const PAIR_KINDS: Record<string, InlineKind> = {
  StrongEmphasis: 'strong',
  Emphasis: 'em',
  Strikethrough: 'strike',
  InlineCode: 'code',
}
const RAW = new Set(['LinkReference', 'HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock', 'HTMLTag', 'Comment', 'ProcessingInstruction'])

const columnsOf = (text: string) => {
  let n = 0
  for (const ch of text) n = ch === '\t' ? n + 4 - (n % 4) : n + 1
  return n
}

/** Positions of the `|` that separate cells (an escaped `\|` is text). */
export function pipes(text: string): number[] {
  const found: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '|') found.push(i)
  }
  return found
}

/**
 * How a table row is split. `starts[i]`: the `|` before cell `i` (-1: the row has no leading `|`). With `closed`, the
 * last of `starts` is the `|` that ends the row, and there is no cell after it.
 */
export function cellStarts(text: string): { starts: number[]; count: number; closed: boolean } {
  const bars = pipes(text)
  const leading = bars.length > 0 && !text.slice(0, bars[0]).trim()
  const starts = leading ? bars : [-1, ...bars]
  const closed = bars.length > 0 && !text.slice(bars[bars.length - 1] + 1).trim() && starts.length > 1
  return { starts, count: closed ? starts.length - 1 : starts.length, closed }
}

function readCells(text: string, offset: number, caret: number): Cell[] {
  const { starts, count } = cellStarts(text)
  const cells: Cell[] = []
  for (let i = 0; i < count; i++) {
    const inner = starts[i] + 1
    const innerEnd = i + 1 < starts.length ? starts[i + 1] : text.length
    const content = text.slice(inner, innerEnd)
    const blank = !content.trim()
    const lead = blank ? Math.min(1, content.length) : content.length - content.trimStart().length
    let contentTo = blank ? inner + lead : innerEnd - (content.length - content.trimEnd().length)
    // A space just typed at the end of the cell shows until the caret leaves.
    if (caret - offset > contentTo && caret - offset <= innerEnd) contentTo = caret - offset
    cells.push({
      from: offset + Math.max(0, starts[i]),
      to: offset + (i === count - 1 ? text.length : innerEnd),
      contentFrom: offset + inner + lead,
      contentTo: offset + contentTo,
    })
  }
  return cells
}

/** One key press asks about the same line many times. A state never changes, so neither does its reading. */
const readings = new WeakMap<EditorState, Map<string, Scan>>()

/** Reads the lines touched by [from, to]. The result is shared: never change it. */
export function scan(state: EditorState, from: number, to: number): Scan {
  const key = `${state.doc.lineAt(from).from}-${state.doc.lineAt(to).to}`
  let known = readings.get(state)
  if (!known) readings.set(state, (known = new Map()))
  let result = known.get(key)
  if (!result) known.set(key, (result = read(state, from, to)))
  return result
}

/** The same for what is on screen, which may be drawn before the parser gets there (and again when it does). */
export const scanToDraw = (state: EditorState, from: number, to: number): Scan => read(state, from, to, DRAW_BUDGET_MS)

function read(state: EditorState, from: number, to: number, budget?: number): Scan {
  const { doc } = state
  const { frontMatter } = structureOf(state)
  const firstLine = doc.lineAt(from)
  const lastLine = doc.lineAt(to)
  const caret = state.selection.main.head
  const lines: LineInfo[] = []
  for (let n = firstLine.number; n <= lastLine.number; n++) {
    const line = doc.line(n)
    lines.push({
      from: line.from, to: line.to, prefix: [], start: line.from, end: line.to,
      quotes: 0, listDepth: 0, itemColumn: 0, heading: 0,
      code: null, codeFirst: false, codeLast: false, table: null, cells: [],
      raw: line.from < frontMatter, hidden: false,
    })
  }
  const pairs: Pair[] = []
  const atoms: Atom[] = []
  const bareLinks: Scan['bareLinks'] = []
  const raw: Span[] = []
  /** Marks at the start of lines, in document order. */
  const starts: (Span & { type: 'quote' | 'list' | 'heading' | 'fence'; level: number })[] = []
  const each = (node: Span, fn: (info: LineInfo, n: number, total: number) => void) => {
    const a = doc.lineAt(node.from).number
    const b = doc.lineAt(node.to).number
    for (let n = Math.max(a, firstLine.number); n <= Math.min(b, lastLine.number); n++) fn(lines[n - firstLine.number], n - a, b - a)
  }
  const infoAt = (pos: number) => lines[doc.lineAt(pos).number - firstLine.number] as LineInfo | undefined

  treeUpTo(state, lastLine.to, budget).iterate({
    from: firstLine.from,
    to: lastLine.to,
    mode: MODE,
    enter(ref) {
      const { name } = ref
      if (name === 'Document') return true
      if (ref.from < frontMatter) return ref.to > frontMatter
      const node: SyntaxNode = ref.node
      const kind = PAIR_KINDS[name]
      if (kind) {
        const open = node.firstChild
        const close = node.lastChild
        if (open && close && open.from !== close.from && open.to < close.from) pairs.push({ kind, open: span(open), close: span(close) })
        return true
      }
      if (RAW.has(name)) {
        raw.push(span(node))
        return false
      }
      if (name.startsWith('ATXHeading')) {
        const level = Number(name.slice(-1))
        const marks = node.getChildren('HeaderMark')
        const info = infoAt(node.from)
        // `#` alone may still become `#tag`: it is a heading once a space follows.
        if (!info || !/[ \t]/.test(doc.sliceString(marks[0].to, marks[0].to + 1))) return true
        info.heading = level
        starts.push({ ...span(marks[0]), type: 'heading', level })
        if (marks.length > 1) {
          const close = marks[marks.length - 1]
          info.end = close.from - (/[ \t]*$/.exec(doc.sliceString(marks[0].to, close.from))?.[0].length ?? 0)
        }
        return true
      }
      if (name.startsWith('SetextHeading')) {
        const mark = node.getChild('HeaderMark')
        if (mark && mark.to - mark.from > 1) each({ from: node.from, to: mark.from - 1 }, (info) => (info.heading = Number(name.slice(-1))))
        return true
      }
      switch (name) {
        case 'Blockquote':
          each(node, (info) => info.quotes++)
          return true
        case 'QuoteMark':
          starts.push({ ...span(node), type: 'quote', level: 0 })
          return false
        case 'ListItem': {
          const mark = node.getChild('ListMark')
          // A marker without text after it may still be something else (`-` → `---`).
          if (!mark || !/[ \t]/.test(doc.sliceString(mark.to, mark.to + 1))) return true
          const line = doc.lineAt(mark.from)
          const before = line.text.slice(0, mark.from - line.from).replace(/^(?:[ \t]*>[ ]?)+/, '')
          const gap = /^[ \t]*/.exec(line.text.slice(mark.to - line.from))![0]
          const column = columnsOf(before) + (mark.to - mark.from) + (gap.length > 4 ? 1 : gap.length)
          each(node, (info) => {
            info.listDepth++
            info.itemColumn = column
          })
          return true
        }
        case 'ListMark':
          starts.push({ ...span(node), type: 'list', level: 0 })
          return false
        case 'FencedCode': {
          const marks = node.getChildren('CodeMark')
          const closed = marks.length > 1
          const hidesClose = closed && hiddenAfter(state, doc.line(Math.max(1, doc.lineAt(node.to).number - 1)).to)?.kind === 'fence'
          each(node, (info, n, total) => {
            info.code = n === 0 ? 'open' : closed && n === total ? 'close' : 'body'
            info.codeFirst = n === 0
            info.codeLast = n === total - (hidesClose ? 1 : 0)
          })
          starts.push({ ...span(marks[0]), type: 'fence', level: 0 })
          return false
        }
        case 'CodeBlock':
          each(node, (info, n, total) => {
            info.code = 'indented'
            info.codeFirst = n === 0
            info.codeLast = n === total
          })
          return false
        case 'TableHeader':
        case 'TableRow': {
          const info = infoAt(node.from)
          if (info) {
            info.table = name === 'TableHeader' ? 'header' : 'row'
            info.cells = readCells(doc.sliceString(node.from, info.to), node.from, caret)
          }
          return true
        }
        case 'HorizontalRule':
          atoms.push({ type: 'rule', ...span(node) })
          return false
        case 'Escape':
          atoms.push({ type: 'escape', from: node.from, to: node.from + 1 })
          return false
        case 'HardBreak': {
          const info = infoAt(node.from)
          if (info && doc.sliceString(node.from, node.from + 1) === '\\') info.end = node.from
          return false
        }
        case 'Image':
        case 'Link': {
          const url = node.getChild('URL')
          const marks = node.getChildren('LinkMark')
          // Only `[text](address)`. References (`[text][id]`) stay as written: `[x]` is usually just text.
          if (!url || marks.length < 4 || doc.sliceString(marks[2].from, marks[2].to) !== '(') return true
          const address = doc.sliceString(url.from, url.to).replace(/^<|>$/g, '')
          const oneLine = (from: number, to: number) => !doc.sliceString(from, to).includes('\n')
          if (name === 'Image') {
            // Split over lines, it stays as written: what is hidden or replaced cannot include a line break.
            if (!oneLine(node.from, node.to)) return true
            atoms.push({ type: 'image', ...span(node), url: address, alt: unescape(doc.sliceString(marks[0].to, marks[1].from)) })
            return false
          }
          if (marks[0].to < marks[1].from && oneLine(marks[1].from, node.to)) pairs.push({ kind: 'link', open: span(marks[0]), close: { from: marks[1].from, to: node.to }, url: address })
          return true
        }
        case 'Autolink': {
          const url = node.getChild('URL')
          if (url) pairs.push({ kind: 'link', open: { from: node.from, to: url.from }, close: { from: url.to, to: node.to }, url: address(doc.sliceString(url.from, url.to)) })
          return false
        }
        case 'URL':
          if (node.parent?.name !== 'Link' && node.parent?.name !== 'Image') bareLinks.push({ ...span(node), url: address(doc.sliceString(node.from, node.to)) })
          return false
      }
      return true
    },
  })

  for (const p of pendingPairs(state)) {
    if (p.open.from >= firstLine.from && p.close.to <= lastLine.to && !pairs.some((q) => q.open.from === p.open.from && q.close.to === p.close.to)) pairs.push(p)
  }

  for (const info of lines) if (!info.raw) readPrefix(info, doc.lineAt(info.from), starts, structureOf(state))
  return { lines, pairs, atoms, bareLinks, raw }
}

function readPrefix(info: LineInfo, line: Line, starts: (Span & { type: string; level: number })[], structure: Structure) {
  const marks = starts.filter((s) => s.from >= line.from && s.to <= line.to)
  let pos = line.from
  for (;;) {
    const rest = line.text.slice(pos - line.from)
    const at = pos + /^[ \t]*/.exec(rest)![0].length
    const mark = marks.find((m) => m.from === at)
    if (!mark) {
      // Text under an item: the spaces that align it are shown as indentation. Extra ones (code) are content.
      if (info.listDepth > 0 && at > pos) {
        let to = pos
        while (to < at && columnsOf(line.text.slice(pos - line.from, to - line.from)) < info.itemColumn) to++
        if (to > pos) {
          info.prefix.push({ type: 'indent', from: pos, to })
          pos = to
        }
      }
      break
    }
    const after = line.text.slice(mark.to - line.from)
    const gap = /^[ \t]*/.exec(after)![0]
    if (mark.type === 'quote') info.prefix.push({ type: 'quote', from: pos, to: (pos = mark.to + (gap ? 1 : 0)) })
    else if (mark.type === 'heading') {
      info.prefix.push({ type: 'heading', level: mark.level, from: pos, to: (pos = Math.min(mark.to + gap.length, Math.max(info.end, mark.to + 1))) })
      break
    } else if (mark.type === 'fence') {
      info.prefix.push({ type: 'fence', from: pos, to: (pos = mark.to) })
      break
    } else {
      if (!gap) break
      const marker = line.text.slice(mark.from - line.from, mark.to - line.from)
      let end = mark.to + (gap.length > 4 ? 1 : gap.length)
      const box = /^\[([ xX])\](?:[ \t]+|$)/.exec(line.text.slice(end - line.from))
      const task = box ? { at: end + 1, done: box[1] !== ' ' } : null
      if (box) end += box[0].length
      info.prefix.push({ type: 'list', marker, task, from: pos, to: end })
      pos = end
    }
  }
  info.start = pos
  if (info.table && info.cells.length) {
    info.start = info.cells[0].contentFrom
    info.end = info.cells[info.cells.length - 1].contentTo
  }
  // Lines hidden with the line break before them have no caret position of their own.
  const hidden = hiddenFrom(structure, line.from - 1)
  if (hidden) {
    info.hidden = true
    info.prefix = []
    info.start = info.end = hidden.from
  }
  info.end = Math.max(info.start, info.end)
}

const span = (node: Span): Span => ({ from: node.from, to: node.to })
const unescape = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1')
/** Bare links may be written without the scheme (`www.x.com`, `a@b.c`). */
const address = (text: string) => (/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : text.includes('@') ? `mailto:${text}` : `https://${text}`)

export function lineInfo(state: EditorState, pos: number): LineInfo {
  return scan(state, pos, pos).lines[0]
}

/** Formatting around a position, outermost first (its edges included). */
export function pairsAround(state: EditorState, from: number, to = from): Pair[] {
  return scan(state, from, to)
    .pairs.filter((p) => p.open.to <= from && p.close.from >= to)
    .sort((a, b) => a.open.from - b.open.from || b.close.to - a.close.to)
}

/** The table cell holding the position. */
export function cellAt(state: EditorState, pos: number): { info: LineInfo; index: number } | null {
  const info = lineInfo(state, pos)
  if (!info.table) return null
  const index = info.cells.findIndex((c) => pos <= c.contentTo || pos < c.to)
  return { info, index: index === -1 ? info.cells.length - 1 : index }
}
