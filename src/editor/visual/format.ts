import type { ChangeSpec, EditorState } from '@codemirror/state'
import type { Command, EditorView, KeyBinding } from '@codemirror/view'
import { parseAssetAddress } from '@/features/assets/assetReferences'
import { exactEdit } from './caret'
import { linkSource } from './links'
import { setStoredMarks, storedMarksField } from './pending'
import { lineInfo, pairsAround, scan, type InlineKind, type LineInfo, type Pair, type Span } from './scan'

/** Formatting commands: each one only writes or removes Markdown marks. */

export type MarkKind = Exclude<InlineKind, 'link'>
export const MARK_TEXT: Record<InlineKind, string> = { strong: '**', em: '*', strike: '~~', code: '`', link: '' }
export type BlockKind = 'bullet' | 'ordered' | 'task' | 'quote'

export interface ActiveFormats {
  marks: ReadonlySet<InlineKind>
  heading: number
  block: ReadonlySet<BlockKind>
  code: boolean
}

export function activeFormats(state: EditorState): ActiveFormats {
  const { main } = state.selection
  const marks = new Set<InlineKind>()
  if (main.empty) {
    for (const p of pairsAround(state, main.head)) marks.add(p.kind)
    for (const kind of state.field(storedMarksField)) marks.add(kind)
  } else {
    const pieces = segments(state, main.from, main.to)
    const { pairs } = scan(state, main.from, main.to)
    for (const kind of ['strong', 'em', 'strike', 'code', 'link'] as const) {
      if (pieces.length && pieces.every((s) => pairs.some((p) => p.kind === kind && p.open.to <= s.from && p.close.from >= s.to))) marks.add(kind)
    }
  }
  const info = lineInfo(state, main.head)
  const list = info.prefix.find((p) => p.type === 'list')
  const block = new Set<BlockKind>()
  if (list?.type === 'list') block.add(list.task ? 'task' : /\d/.test(list.marker) ? 'ordered' : 'bullet')
  if (info.quotes) block.add('quote')
  return { marks, heading: info.heading, block, code: info.code !== null }
}

/** The selected text line by line, without markup or surrounding spaces, cut where a partly selected format begins or ends. */
function segments(state: EditorState, from: number, to: number): Span[] {
  const { lines, pairs } = scan(state, from, to)
  const found: Span[] = []
  for (const info of lines) {
    if (info.hidden || info.code) continue
    const spans = info.cells.length ? info.cells.map((c) => ({ from: c.contentFrom, to: c.contentTo })) : [{ from: info.start, to: info.end }]
    for (const s of spans) {
      let a = Math.max(s.from, from)
      const b = Math.min(s.to, to)
      const cuts = pairs
        .filter((p) => p.open.from >= s.from && p.close.to <= s.to && p.open.from < b && p.close.to > a && !(a <= p.open.from && b >= p.close.to) && !(a >= p.open.to && b <= p.close.from))
        .flatMap((p) => [p.open, p.close])
        .filter((m) => m.from < b && m.to > a)
        .sort((x, y) => x.from - y.from)
      for (const cut of cuts) {
        push(a, cut.from)
        a = Math.max(a, cut.to)
      }
      push(a, b)
    }
  }
  function push(a: number, b: number) {
    const text = state.sliceDoc(a, b)
    if (text.trim()) found.push({ from: a + text.length - text.trimStart().length, to: b - (text.length - text.trimEnd().length) })
  }
  return found
}

function dispatch(view: EditorView, changes: ChangeSpec[], selection?: { anchor: number; head?: number }) {
  if (!changes.length && !selection) return
  const set = view.state.changes(changes)
  const { main } = view.state.selection
  view.dispatch({
    changes: set,
    selection: selection ?? { anchor: set.mapPos(main.anchor, main.anchor <= main.head ? 1 : -1), head: set.mapPos(main.head, main.empty ? 1 : main.anchor <= main.head ? -1 : 1) },
    annotations: exactEdit.of(true),
    userEvent: 'input.format',
    scrollIntoView: true,
  })
}
const remove = (s: Span): ChangeSpec => ({ from: s.from, to: s.to })

export const toggleMark =
  (kind: MarkKind): Command =>
  (view) => {
    const { state } = view
    if (state.readOnly) return false
    const { main } = state.selection
    const mark = MARK_TEXT[kind]

    if (main.empty) {
      const info = lineInfo(state, main.head)
      if (info.code) return true
      const pair = pairsAround(state, main.head).find((p) => p.kind === kind)
      if (!pair) {
        // Nothing to format yet: the next text typed will be.
        const stored = state.field(storedMarksField)
        view.dispatch({ effects: setStoredMarks.of(stored.includes(kind) ? stored.filter((k) => k !== kind) : [...stored, kind]) })
      } else if (main.head === pair.close.from) dispatch(view, [], { anchor: pair.close.to }) // done with it: go on without
      else dispatch(view, [remove(pair.open), remove(pair.close)])
      return true
    }

    const pieces = segments(state, main.from, main.to)
    if (!pieces.length) return true
    const pairs = scan(state, main.from, main.to).pairs.filter((p) => p.kind === kind)
    const covers = (p: Pair, s: Span) => p.open.to <= s.from && p.close.from >= s.to
    const changes: ChangeSpec[] = []
    if (pieces.every((s) => pairs.some((p) => covers(p, s)))) {
      const touched = new Set(pieces.map((s) => pairs.find((p) => covers(p, s))!))
      for (const pair of touched) {
        const inside = pieces.filter((s) => covers(pair, s))
        changes.push(remove(pair.open), remove(pair.close))
        // What was not selected stays formatted.
        for (const rest of [
          { from: pair.open.to, to: inside[0].from },
          { from: inside[inside.length - 1].to, to: pair.close.from },
        ]) {
          const text = state.sliceDoc(rest.from, rest.to)
          if (!text.trim()) continue
          changes.push({ from: rest.from + text.length - text.trimStart().length, insert: mark }, { from: rest.to - (text.length - text.trimEnd().length), insert: mark })
        }
      }
    } else {
      for (const s of pieces) {
        if (pairs.some((p) => covers(p, s))) continue
        const inner = pairs.filter((p) => p.open.from >= s.from && p.close.to <= s.to)
        for (const p of inner) changes.push(remove(p.open), remove(p.close))
        changes.push({ from: s.from, insert: mark }, { from: s.to, insert: mark })
      }
    }
    // Select the same text again, inside the marks.
    const set = state.changes(changes)
    const a = set.mapPos(pieces[0].from, 1)
    const b = set.mapPos(pieces[pieces.length - 1].to, -1)
    dispatch(view, changes, main.anchor <= main.head ? { anchor: a, head: Math.max(a, b) } : { anchor: Math.max(a, b), head: a })
    return true
  }

function selectedLines(state: EditorState): LineInfo[] {
  const { from, to } = state.selection.main
  const lines = scan(state, from, to).lines.filter((l) => !l.hidden && !l.code && !l.table && !l.raw)
  return lines.length > 1 ? lines.filter((l) => l.start < l.end || l.prefix.length) : lines
}

export const setHeading =
  (level: number): Command =>
  (view) => {
    if (view.state.readOnly) return false
    const changes: ChangeSpec[] = []
    for (const info of selectedLines(view.state)) {
      const mark = info.prefix.find((p) => p.type === 'heading')
      const next = level && !(mark && info.heading === level) ? `${'#'.repeat(level)} ` : ''
      if (mark) changes.push({ from: mark.from, to: mark.to, insert: next })
      else if (info.heading) continue // underlined title: the line below defines it
      else if (next) changes.push({ from: info.start, insert: next })
    }
    dispatch(view, changes)
    return true
  }

const isText = (state: EditorState, n: number) => {
  if (n < 1 || n > state.doc.lines || !state.doc.line(n).text.trim()) return false
  const info = lineInfo(state, state.doc.line(n).from)
  return !info.prefix.length && !info.table && !info.code && !info.heading && !info.hidden
}

export const toggleBlock =
  (kind: BlockKind): Command =>
  (view) => {
    const { state } = view
    if (state.readOnly) return false
    const lines = selectedLines(state)
    if (!lines.length) return true
    const changes: ChangeSpec[] = []
    const listOf = (l: LineInfo) => l.prefix.find((p) => p.type === 'list')
    const is = (l: LineInfo) => {
      const list = listOf(l)
      return kind === 'quote' ? l.quotes > 0 : list?.type === 'list' && kind === (list.task ? 'task' : /\d/.test(list.marker) ? 'ordered' : 'bullet')
    }
    const off = lines.every(is)
    const first = state.doc.lineAt(lines[0].from).number
    const last = state.doc.lineAt(lines[lines.length - 1].from).number

    let number = 0
    for (const info of lines) {
      if (kind === 'quote') {
        const mark = info.prefix.find((p) => p.type === 'quote')
        if (off && mark) changes.push(remove(mark))
        else if (!off && !mark) changes.push({ from: info.from, insert: '> ' })
        continue
      }
      const list = listOf(info)
      const marker = kind === 'bullet' ? '- ' : kind === 'task' ? '- [ ] ' : `${++number}. `
      if (list?.type === 'list') {
        const lead = /^[ \t]*/.exec(state.sliceDoc(list.from, list.to))![0].length
        changes.push({ from: list.from + (off ? 0 : lead), to: list.to, insert: off ? '' : marker })
      } else {
        const heading = info.prefix.find((p) => p.type === 'heading')
        changes.push({ from: heading?.from ?? info.start, to: info.start, insert: marker })
      }
    }
    // Markdown joins adjacent lines of text: a blank line keeps the neighbours out of the new block (or the text out of the old one).
    const neighbour = (n: number) => (off ? n >= 1 && n <= state.doc.lines && !!state.doc.line(n).text.trim() : isText(state, n))
    if (neighbour(first - 1)) changes.unshift({ from: state.doc.line(first).from, insert: '\n' })
    if (neighbour(last + 1) && isText(state, last + 1)) changes.push({ from: state.doc.line(last).to, insert: '\n' })
    dispatch(view, changes)
    return true
  }

/** Puts a block of its own below the current line, separated as Markdown needs. */
function insertBlock(view: EditorView, text: string, caret: number): boolean {
  const { state } = view
  if (state.readOnly) return false
  const info = lineInfo(state, state.selection.main.head)
  if (info.table || info.code) return true
  const line = state.doc.lineAt(state.selection.main.head)
  const blank = !line.text.trim()
  const lead = blank ? (line.number > 1 && state.doc.line(line.number - 1).text.trim() ? '\n' : '') : '\n\n'
  const tail = line.number === state.doc.lines ? '\n' : state.doc.line(line.number + 1).text.trim() ? '\n' : ''
  const from = blank ? line.from : line.to
  dispatch(view, [{ from, to: line.to, insert: lead + text + tail }], { anchor: from + lead.length + caret })
  return true
}
export const insertCodeBlock: Command = (view) => {
  const { state } = view
  const { main } = state.selection
  if (main.empty) return insertBlock(view, '```\n\n```', 4)
  if (state.readOnly || lineInfo(state, main.from).code) return true
  const from = state.doc.lineAt(main.from).from
  const to = state.doc.lineAt(main.to).to
  dispatch(view, [{ from, insert: '```\n' }, { from: to, insert: '\n```' }], { anchor: from + 4 })
  return true
}
export const insertRule: Command = (view) => insertBlock(view, '---\n', 4)
export const insertTable: Command = (view) => insertBlock(view, '|  |  |\n|---|---|\n|  |  |', 2)

// ---------------- Links ----------------

export interface LinkTarget extends Span {
  kind: 'link' | 'image'
  text: string
  url: string
  /** False when a new link will be created. */
  existing: boolean
}

/** The link or image at the caret, or what is selected, to fill the link dialog. */
export function linkTarget(state: EditorState, pos?: number): LinkTarget {
  const main = pos === undefined ? state.selection.main : { from: pos, to: pos }
  const { atoms, bareLinks } = scan(state, main.from, main.to)
  const image = atoms.find((a) => a.type === 'image' && a.from <= main.from && a.to >= main.to)
  if (image?.type === 'image') return { kind: 'image', from: image.from, to: image.to, text: image.alt, url: image.url, existing: true }
  const link = pairsAround(state, main.from, main.to).find((p) => p.kind === 'link')
  if (link) {
    const text = state.sliceDoc(link.open.to, link.close.from)
    return { kind: 'link', from: link.open.from, to: link.close.to, text, url: link.url ?? '', existing: true }
  }
  const bare = bareLinks.find((l) => l.from <= main.from && l.to >= main.to)
  if (bare) return { kind: 'link', from: bare.from, to: bare.to, text: state.sliceDoc(bare.from, bare.to), url: bare.url, existing: true }
  const line = state.doc.lineAt(main.from)
  const to = Math.min(main.to, line.to)
  return { kind: 'link', from: main.from, to, text: state.sliceDoc(main.from, to), url: '', existing: false }
}

/** The reference to an image kept by DrivePad is not an address to be read or edited by hand. */
export const isAssetImage = (target: LinkTarget) => target.kind === 'image' && parseAssetAddress(target.url) !== null

/** `url: null` removes the link and keeps its text. */
export function applyLink(view: EditorView, target: LinkTarget, text: string, url: string | null) {
  if (view.state.readOnly) return
  // Untouched text keeps its own formatting (`[**a**](…)`); typed text is escaped.
  const untouched = target.kind === 'link' && text === target.text && text.trim()
  const label = untouched && text.replace(/(?<!\\)[[\]]/g, '\\$&')
  const source = url === null ? text : label ? linkSource('x', url).replace('[x]', () => `[${label}]`) : linkSource(text, url, target.kind === 'image')
  const to = Math.min(target.to, view.state.doc.length)
  dispatch(view, [{ from: Math.min(target.from, to), to, insert: source }], { anchor: target.from + source.length })
}

export const formatKeymap: KeyBinding[] = [
  { key: 'Mod-b', run: toggleMark('strong'), preventDefault: true },
  { key: 'Mod-i', run: toggleMark('em'), preventDefault: true },
  { key: 'Mod-Shift-x', run: toggleMark('strike'), preventDefault: true },
  { key: 'Mod-e', run: toggleMark('code'), preventDefault: true },
  { key: 'Mod-Shift-7', run: toggleBlock('ordered'), preventDefault: true },
  { key: 'Mod-Shift-8', run: toggleBlock('bullet'), preventDefault: true },
  { key: 'Mod-Shift-9', run: toggleBlock('task'), preventDefault: true },
  ...[0, 1, 2, 3, 4, 5, 6].map((level): KeyBinding => ({ key: `Mod-Alt-${level}`, run: setHeading(level), preventDefault: true })),
]
