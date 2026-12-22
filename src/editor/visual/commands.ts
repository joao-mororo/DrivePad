import { history, historyKeymap, standardKeymap } from '@codemirror/commands'
import { ChangeSet, EditorSelection, findClusterBreak, type EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap, type Command, type KeyBinding } from '@codemirror/view'
import { backspace, enter, shiftItems, type TextEdit } from '../listEditing'
import { deletion, exactEdit, restingPlace } from './caret'
import { storedMarksField } from './pending'
import { cellAt, hiddenAfter, lineInfo, pairsAround, scan, type LineInfo } from './scan'
import { formatKeymap, MARK_TEXT } from './format'

function apply(view: EditorView, edit: TextEdit, userEvent: string): true {
  view.dispatch({
    changes: edit.from === edit.to && !edit.insert ? undefined : { from: edit.from, to: edit.to, insert: edit.insert },
    selection: { anchor: edit.selection.start, head: edit.selection.end },
    annotations: exactEdit.of(true),
    scrollIntoView: true,
    userEvent,
  })
  return true
}
const replace = (view: EditorView, from: number, to: number, insert: string, caret = from + insert.length, userEvent = 'input') =>
  apply(view, { from, to, insert, selection: { start: caret, end: caret } }, userEvent)
const moveTo = (view: EditorView, pos: number): true => {
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: true, userEvent: 'select' })
  return true
}

const caretOf = (state: EditorState) => (state.selection.main.empty ? state.selection.main.head : null)
/** Quote marks and alignment to repeat on the next line of the same block. */
export const alignment = (state: EditorState, info: LineInfo) =>
  info.prefix
    .filter((p) => p.type === 'quote' || p.type === 'indent' || p.type === 'list')
    .map((p) => (p.type === 'list' ? ' '.repeat(info.itemColumn) : state.sliceDoc(p.from, p.to)))
    .join('')

// ---------------- Tables ----------------

function tableBounds(state: EditorState, info: LineInfo): { first: number; last: number } {
  let first = state.doc.lineAt(info.from).number
  let last = first
  while (first > 1 && (lineInfo(state, state.doc.line(first - 1).from).table || lineInfo(state, state.doc.line(first - 1).from).hidden)) first--
  while (last < state.doc.lines && (lineInfo(state, state.doc.line(last + 1).from).table || lineInfo(state, state.doc.line(last + 1).from).hidden)) last++
  return { first, last }
}
const isEmptyRow = (info: LineInfo) => info.cells.every((c) => c.contentFrom >= c.contentTo)

/** Moves to a cell of another row, adding a row at the end of the table. */
function toRow(view: EditorView, info: LineInfo, index: number): true {
  const { state } = view
  let next = state.doc.lineAt(info.from).number + 1
  if (next <= state.doc.lines && lineInfo(state, state.doc.line(next).from).hidden) next++
  const target = next <= state.doc.lines ? lineInfo(state, state.doc.line(next).from) : null
  if (target?.table) return moveTo(view, target.cells[Math.min(index, target.cells.length - 1)].contentTo)
  // The header may be the last visible row: the new one goes below the `|---|` line.
  const end = hiddenAfter(state, info.to)?.to ?? info.to
  const quote = alignment(state, info)
  const columns = Math.max(1, info.cells.length)
  const row = `\n${quote}|${'  |'.repeat(columns)}`
  return replace(view, end, end, row, end + 1 + quote.length + 2 + index * 3)
}

/** Leaves a table or code block downwards; the blank line is what ends a table in Markdown. */
function leaveBelow(view: EditorView, lastLine: number): true {
  const { doc } = view.state
  const line = doc.line(lastLine)
  for (let n = lastLine + 1; n <= doc.lines; n++) {
    if (lineInfo(view.state, doc.line(n).from).hidden) continue
    if (doc.line(n).text.trim() || n < doc.lines) return moveTo(view, restingPlace(view.state, doc.line(n).from))
  }
  return replace(view, line.to, doc.length, '\n\n')
}

const enterInTable = (view: EditorView): boolean => {
  const head = caretOf(view.state)
  const at = head === null ? null : cellAt(view.state, head)
  if (!at) return false
  const { last } = tableBounds(view.state, at.info)
  const line = view.state.doc.lineAt(at.info.from)
  if (line.number === last && at.info.table === 'row' && isEmptyRow(at.info)) {
    // Enter on an empty last row ends the table, like an empty list item ends the list.
    return replace(view, line.from, line.to, view.state.doc.lines > last ? '' : '\n')
  }
  return toRow(view, at.info, at.index)
}

const moveCell =
  (step: 1 | -1): Command =>
  (view) => {
    const { state } = view
    const at = cellAt(state, state.selection.main.head)
    if (!at) return false
    const index = at.index + step
    if (index >= 0 && index < at.info.cells.length) return moveTo(view, at.info.cells[index].contentTo)
    if (step === 1) return toRow(view, at.info, 0)
    for (let n = state.doc.lineAt(at.info.from).number - 1; n >= 1; n--) {
      const info = lineInfo(state, state.doc.line(n).from)
      if (info.hidden) continue
      return info.table ? moveTo(view, info.cells[info.cells.length - 1].contentTo) : true
    }
    return true
  }

// ---------------- Enter ----------------

/** Deletes the selection, as the first half of a command that inserts. */
function deleteSelection(view: EditorView) {
  const { main } = view.state.selection
  if (main.empty) return
  const { changes, from } = deletion(view.state, main.from, main.to)
  view.dispatch({ changes, selection: { anchor: from }, annotations: exactEdit.of(true), userEvent: 'delete.selection' })
}

const pressEnter: Command = (view) => {
  if (view.state.readOnly) return false
  deleteSelection(view)
  const { state } = view
  const { doc } = state
  const pos = state.selection.main.head
  const info = lineInfo(state, pos)
  if (info.table) return enterInTable(view)
  const line = doc.lineAt(pos)

  if (info.code) {
    if (info.code === 'open') {
      const next = line.number < doc.lines ? doc.line(line.number + 1) : null
      // The block was closed while its first line was typed: just go in.
      if (pos === line.to && next && !next.text.trim() && line.number + 2 <= doc.lines && isFenceEnd(state, line.number + 2)) return moveTo(view, next.to)
      const unclosed = !Array.from({ length: doc.lines - line.number }, (_, i) => line.number + 1 + i).some((n) => isFenceEnd(state, n))
      const lead = alignment(state, info)
      const fence = /[`~]{3,}/.exec(line.text)?.[0] ?? '```'
      if (pos === line.to && unclosed) return replace(view, pos, pos, `\n${lead}\n${lead}${fence}`, pos + 1 + lead.length)
    }
    const own = /^[ \t]*/.exec(state.sliceDoc(info.start, pos))![0]
    return replace(view, pos, pos, '\n' + alignment(state, info) + own)
  }

  if (info.heading && pos === info.start && info.end > info.start) {
    // At the start of a title: make room above it.
    const mark = info.prefix.find((p) => p.type === 'heading')
    if (mark) return replace(view, mark.from, mark.from, '\n' + alignment(state, { ...info, prefix: info.prefix.filter((p) => p.type !== 'list') }), undefined)
  }

  // Formatting does not cross lines: close it here and open it again on the next one.
  const around = pairsAround(state, pos).filter((p) => p.kind !== 'link')
  const inside = around.filter((p) => state.sliceDoc(p.open.to, pos).trim() && state.sliceDoc(pos, p.close.from).trim())
  let at = pos
  for (const p of around) {
    if (inside.includes(p)) continue
    if (!state.sliceDoc(pos, p.close.from).trim()) at = Math.max(at, p.close.to)
    else at = Math.min(at, p.open.from)
  }
  const text = (p: (typeof inside)[number], side: 'open' | 'close') => state.sliceDoc(p[side].from, p[side].to)
  const closers = [...inside].reverse().map((p) => text(p, 'close')).join('')
  const openers = inside.map((p) => text(p, 'open')).join('')
  const before = inside.length ? /[ \t]*$/.exec(state.sliceDoc(info.start, at))![0].length : 0
  const after = inside.length ? /^[ \t]*/.exec(state.sliceDoc(at, info.to))![0].length : 0
  const split = ChangeSet.of(inside.length ? { from: at - before, to: at + after, insert: closers + openers } : [], doc.length)
  const splitDoc = split.apply(doc).toString()
  const caret = at - before + closers.length

  const edit = enter(splitDoc, caret, { separate: true }) ?? {
    from: caret,
    to: caret,
    insert: '\n' + (info.prefix.some((p) => p.type === 'list') || !line.text.trim() ? '' : alignment(state, info)),
    selection: { start: 0, end: 0 },
  }
  if (!edit.selection.start) edit.selection.start = edit.selection.end = caret + edit.insert.length
  view.dispatch({
    changes: split.compose(ChangeSet.of({ from: edit.from, to: edit.to, insert: edit.insert }, splitDoc.length)),
    // After the marks that were opened again.
    selection: { anchor: edit.selection.start + openers.length },
    annotations: exactEdit.of(true),
    scrollIntoView: true,
    userEvent: 'input',
  })
  return true
}
const isFenceEnd = (state: EditorState, n: number) => /^[ \t>]*(?:`{3,}|~{3,})[ \t]*$/.test(state.doc.line(n).text)

/** Shift+Enter: another line in the same item or paragraph. */
const lineBreak: Command = (view) => {
  if (view.state.readOnly) return false
  const info = lineInfo(view.state, view.state.selection.main.head)
  if (info.table) return true
  if (info.code) return pressEnter(view)
  deleteSelection(view)
  const pos = view.state.selection.main.head
  return replace(view, pos, pos, '\n' + alignment(view.state, info))
}

// ---------------- Deleting ----------------

/** Skips the marks next to a position, to reach the text on the other side. */
function skipMarks(state: EditorState, pos: number, side: -1 | 1): number {
  const { pairs, atoms } = scan(state, pos, pos)
  const spans = [...pairs.flatMap((p) => [p.open, p.close]), ...atoms.filter((a) => a.type === 'escape')]
  for (;;) {
    const next = spans.find((s) => s.to > s.from && (side < 0 ? s.to === pos : s.from === pos))
    if (!next) return pos
    pos = side < 0 ? next.from : next.to
  }
}

function deleteText(view: EditorView, from: number, to: number, userEvent: string): true {
  const result = deletion(view.state, from, to)
  // Deleting forwards leaves the caret where it was, on its side of the marks.
  const anchor = Math.min(result.from, view.state.selection.main.head)
  view.dispatch({ changes: result.changes, selection: { anchor }, annotations: exactEdit.of(true), scrollIntoView: true, userEvent })
  return true
}

const pressBackspace: Command = (view) => {
  const { state } = view
  const head = caretOf(state)
  if (head === null || state.readOnly) return false
  const info = lineInfo(state, head)
  const { doc } = state
  const pos = skipMarks(state, head, -1)

  if (info.table) {
    const { index } = cellAt(state, head)!
    if (head > info.cells[index].contentFrom) return deletePrevious(view, pos, info.cells[index].contentFrom)
    const line = doc.lineAt(head)
    if (index === 0 && info.table === 'row' && isEmptyRow(info)) {
      const above = doc.line(line.number - 1)
      const target = lineInfo(state, above.from).hidden ? line.number - 2 : line.number - 1
      const cells = lineInfo(state, doc.line(target).from).cells
      return replace(view, above.to, line.to, '', cells[cells.length - 1].contentTo, 'delete.backward')
    }
    return true // never eats the `|` that holds the table together
  }

  if (pos > info.start) return deletePrevious(view, pos, info.start)

  // At the start of the line: first out of its structure, one level at a time.
  const line = doc.lineAt(head)
  const part = info.prefix[info.prefix.length - 1]
  if (part && info.code !== 'body') {
    if (part.type === 'list') {
      const edit = backspace(doc.toString(), part.to, { separate: true })
      if (edit) return apply(view, edit, 'delete.backward')
    }
    if (part.type === 'fence') {
      const close = line.number + 2 <= doc.lines && !doc.line(line.number + 1).text.trim() && isFenceEnd(state, line.number + 2)
      return close ? replace(view, part.from, doc.line(line.number + 2).to, '', part.from, 'delete.backward') : true
    }
    if (part.type !== 'indent') return replace(view, part.from, part.to, '', part.from, 'delete.backward')
  }
  if (line.number === 1) return true

  // Joining with the line above.
  let above = lineInfo(state, doc.line(line.number - 1).from)
  if (above.hidden) {
    above = lineInfo(state, above.start)
    if (hiddenAfter(state, above.to)?.kind === 'setext') return replace(view, above.to, info.start, '', above.to, 'delete.backward')
  }
  if (above.table || (above.code && !info.code)) {
    // Text cannot be joined to a table or code block; an empty line can go.
    if (!line.text.trim()) return replace(view, line.from - 1, line.to, '', above.end, 'delete.backward')
    return moveTo(view, above.end)
  }
  if (info.code === 'body' && above.code === 'open') {
    const last = line.number + 1 <= doc.lines && isFenceEnd(state, line.number + 1)
    if (line.text.trim() || !last) return true
    const open = above.prefix.find((p) => p.type === 'fence')
    return open ? replace(view, open.from, doc.line(line.number + 1).to, '', open.from, 'delete.backward') : true
  }
  if (scan(state, above.from, above.from).atoms.some((a) => a.type === 'rule')) {
    return replace(view, above.from, line.from, '', above.from + (info.start - info.from), 'delete.backward')
  }
  return replace(view, above.to, info.start, '', above.to, 'delete.backward')
}

function deletePrevious(view: EditorView, pos: number, min: number): true {
  const { state } = view
  const line = state.doc.lineAt(pos)
  const image = scan(state, pos, pos).atoms.find((a) => a.type !== 'escape' && a.to === pos)
  if (image) return deleteText(view, image.from, image.to, 'delete.backward')
  const from = Math.max(min, line.from + findClusterBreak(line.text, pos - line.from, false))
  return from < pos ? deleteText(view, from, pos, 'delete.backward') : true
}

const pressDelete: Command = (view) => {
  const { state } = view
  const head = caretOf(state)
  if (head === null || state.readOnly) return false
  const info = lineInfo(state, head)
  const { doc } = state
  const pos = skipMarks(state, head, 1)
  const limit = info.table ? info.cells[cellAt(state, head)!.index].contentTo : info.end
  if (pos < limit) {
    const atom = scan(state, pos, pos).atoms.find((a) => a.type !== 'escape' && a.from === pos)
    if (atom) return deleteText(view, atom.from, atom.to, 'delete.forward')
    const line = doc.lineAt(pos)
    return deleteText(view, pos, line.from + findClusterBreak(line.text, pos - line.from, true), 'delete.forward')
  }
  if (info.table) return true
  const line = doc.lineAt(head)
  if (line.number === doc.lines) return true
  const below = lineInfo(state, doc.line(line.number + 1).from)
  if (below.hidden || below.table || (!!below.code !== !!info.code && doc.line(line.number + 1).text.trim() && line.text.trim()) || info.code === 'open' || below.code === 'close') return true
  if (!line.text.trim()) return replace(view, line.from, line.to + 1, '', line.from + (below.start - below.from), 'delete.forward')
  return replace(view, info.to, below.start, '', head, 'delete.forward')
}

// ---------------- Moving ----------------

/** Hidden marks at the edges of a line are not stops: the caret goes straight to the next line. */
const leaveLine =
  (side: -1 | 1): Command =>
  (view) => {
    const { state } = view
    const head = caretOf(state)
    if (head === null) return false
    const info = lineInfo(state, head)
    if (side < 0) {
      if (head !== info.start || info.start === info.from || info.from === 0) return false
      return moveTo(view, restingPlace(state, info.from - 1))
    }
    const to = hiddenAfter(state, info.to)?.to ?? info.to
    if (head !== info.end || (info.end === info.to && to === info.to)) return false
    return to < state.doc.length ? moveTo(view, restingPlace(state, to + 1)) : true
  }

/** ↓ on the last line of a document that ends in a table or code block: continue writing below it. */
const leaveBlockDown: Command = (view) => {
  const { state } = view
  const head = caretOf(state)
  if (head === null || state.readOnly) return false
  const info = lineInfo(state, head)
  if (!info.table && !info.code) return false
  const end = hiddenAfter(state, info.to)?.to ?? info.to
  return end === state.doc.length && info.code !== 'open' && info.code !== 'indented' ? leaveBelow(view, state.doc.lineAt(end).number) : false
}

/** Mod+Enter: checks the task, or leaves the block. */
const modEnter: Command = (view) => {
  const { state } = view
  const info = lineInfo(state, state.selection.main.head)
  const list = info.prefix.find((p) => p.type === 'list')
  if (list?.type === 'list' && list.task) {
    view.dispatch({ changes: { from: list.task.at, to: list.task.at + 1, insert: list.task.done ? ' ' : 'x' }, userEvent: 'input.task' })
    return true
  }
  if (!info.table && !info.code) return false
  let last = info.table ? tableBounds(state, info).last : state.doc.lineAt(info.from).number
  while (info.code && last < state.doc.lines && ['body', 'close'].includes(lineInfo(state, state.doc.line(last + 1).from).code ?? '')) last++
  return leaveBelow(view, last)
}

const pressTab =
  (direction: 'in' | 'out'): Command =>
  (view) => {
    const { state } = view
    if (state.readOnly) return false
    const { main } = state.selection
    if (cellAt(state, main.head)) return moveCell(direction === 'in' ? 1 : -1)(view)
    const edit = shiftItems(state.doc.toString(), main.from, main.to, direction)
    if (edit) return apply(view, edit, 'input')
    if (direction === 'out') return false // leaves the editor, as everywhere on the web
    view.dispatch(state.replaceSelection('\t'), { userEvent: 'input' })
    return true
  }

// ---------------- Typing ----------------

const typing = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view
  if (state.readOnly || view.composing) return false
  const line = state.doc.lineAt(from)

  // Third backtick of a line: close the block right away, or the rest of the document would turn into code.
  if (text === '`' && from === to && from === line.to && /^[ \t>]*``$/.test(line.text) && !lineInfo(state, from).code) {
    const lead = line.text.slice(0, -2)
    return replace(view, from, from, `\`\n${lead}\n${lead}\`\`\``, from + 1)
  }

  const info = lineInfo(state, from)
  if (info.table) {
    // In a finished row `|` is text; in one still being typed it starts the next cell.
    const open = info.cells[info.cells.length - 1].to === info.cells[info.cells.length - 1].contentTo
    if (open && !text.includes('\n')) return false
    const safe = text.replace(/\s*\n\s*/g, ' ').replace(/(?<!\\)\|/g, '\\|')
    if (safe === text) return false
    const { changes, from: at } = from < to ? deletion(state, from, to, safe) : { changes: [{ from, insert: safe }], from }
    view.dispatch({ changes, selection: { anchor: at + safe.length }, annotations: exactEdit.of(true), userEvent: 'input.type', scrollIntoView: true })
    return true
  }
  // Text right below a table would become one of its rows.
  if (from === to && line.length === 0 && line.number > 1 && !text.startsWith('|')) {
    const above = lineInfo(state, state.doc.line(line.number - 1).from)
    if (above.table || (above.hidden && lineInfo(state, above.start).table)) return replace(view, from, from, '\n' + text)
  }

  const stored = state.field(storedMarksField)
  if (stored.length && from === to && text.trim()) {
    const marks = stored.map((kind) => MARK_TEXT[kind])
    const lead = /^\s*/.exec(text)![0]
    const insert = lead + marks.join('') + text.slice(lead.length) + [...marks].reverse().join('')
    return replace(view, from, from, insert, from + lead.length + marks.join('').length + text.length - lead.length)
  }
  return false
})

/** Pasting into a table cell keeps it one cell. */
const pasting = EditorView.domEventHandlers({
  paste(event, view) {
    const text = event.clipboardData?.getData('text/plain')
    const { main } = view.state.selection
    const at = text ? cellAt(view.state, main.head) : null
    if (!at || view.state.readOnly || !text || !/[\n|]/.test(text)) return false
    const safe = text.trim().replace(/\s*\r?\n\s*/g, ' ').replace(/(?<!\\)\|/g, '\\|')
    const { changes, from } = deletion(view.state, main.from, main.to, safe)
    view.dispatch({ changes, selection: { anchor: from + safe.length }, annotations: exactEdit.of(true), userEvent: 'input.paste', scrollIntoView: true })
    event.preventDefault()
    return true
  },
  // With nothing selected CodeMirror would take the whole line; the source mode does nothing.
  copy: (event, view) => ignoreEmpty(event, view),
  cut: (event, view) => ignoreEmpty(event, view),
})
function ignoreEmpty(event: Event, view: EditorView): boolean {
  if (!view.state.selection.main.empty) return false
  event.preventDefault()
  return true
}

const home: Command = (view) => {
  const head = caretOf(view.state)
  if (head === null) return false
  const line = view.moveToLineBoundary(EditorSelection.cursor(head), false)
  return moveTo(view, restingPlace(view.state, line.head))
}

const bindings: KeyBinding[] = [
  { key: 'Enter', run: pressEnter, shift: lineBreak },
  { key: 'Mod-Enter', run: modEnter },
  { key: 'Backspace', run: pressBackspace, shift: pressBackspace },
  { key: 'Delete', run: pressDelete },
  { key: 'Tab', run: pressTab('in'), shift: pressTab('out') },
  { key: 'ArrowLeft', run: leaveLine(-1) },
  { key: 'Mod-ArrowLeft', mac: 'Alt-ArrowLeft', run: leaveLine(-1) },
  { key: 'ArrowRight', run: leaveLine(1) },
  { key: 'Mod-ArrowRight', mac: 'Alt-ArrowRight', run: leaveLine(1) },
  { key: 'ArrowDown', run: leaveBlockDown },
  { key: 'Home', run: home },
  { key: 'Escape', run: (view) => (view.contentDOM.blur(), true) },
]

export const visualCommands: Extension = [
  storedMarksField,
  history(),
  typing,
  pasting,
  keymap.of([...bindings, ...formatKeymap, ...historyKeymap, ...standardKeymap]),
]
