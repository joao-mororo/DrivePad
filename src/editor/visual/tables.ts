import { isolateHistory } from '@codemirror/commands'
import type { ChangeSpec, EditorState } from '@codemirror/state'
import type { Command, EditorView } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { exactEdit } from './caret'
import { alignment } from './commands'
import { cellAt, cellStarts, lineInfo } from './scan'
import { treeUpTo } from './tree'

/**
 * Adding and deleting rows and columns of a Markdown table. The table is the parser's (`Table`, with its header,
 * `|---|` line and rows), its cells are split by `cellStarts` like everywhere else in the editor, and each operation
 * only inserts or removes cells and lines: the text of the other cells, the alignments and the escaped `\|` stay as
 * they are. Before anything is changed, the result is read again: if it would not be the same table with the
 * expected rows and columns, nothing happens.
 */

interface Row {
  kind: 'header' | 'delimiter' | 'row'
  /** Number of the line in the document. */
  line: number
  /** Where the table's text starts in the line (after `> ` or the indentation of a list), and the end of the line. */
  from: number
  to: number
  starts: number[]
  count: number
  closed: boolean
}

interface Table {
  rows: Row[]
  columns: number
}

function tableNode(state: EditorState, pos: number, upTo: number): SyntaxNode | null {
  const tree = treeUpTo(state, upTo)
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) if (node.name === 'Table') return node
  }
  return null
}

const KIND: Record<string, Row['kind']> = { TableHeader: 'header', TableDelimiter: 'delimiter', TableRow: 'row' }

function readTable(state: EditorState, pos: number): Table | null {
  // The whole table, however long: a menu action may wait for the parser.
  const node = tableNode(state, pos, state.doc.length)
  if (!node) return null
  const rows: Row[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const kind = KIND[child.name]
    if (!kind) continue
    const line = state.doc.lineAt(child.from)
    rows.push({ kind, line: line.number, from: child.from, to: line.to, ...cellStarts(state.sliceDoc(child.from, line.to)) })
  }
  if (rows[0]?.kind !== 'header' || rows[1]?.kind !== 'delimiter') return null
  return { rows, columns: rows[0].count }
}

/** What the toolbar needs, read on every change: only the caret's line and the header. */
export interface TableState {
  header: boolean
  columns: number
}

export function tableState(state: EditorState): TableState | null {
  const { head } = state.selection.main
  const at = cellAt(state, head)
  const header = at && tableNode(state, head, head)?.getChild('TableHeader')
  if (!at || !header) return null
  const line = state.doc.lineAt(header.from)
  return { header: at.info.table === 'header', columns: cellStarts(state.sliceDoc(header.from, line.to)).count }
}

interface Place {
  table: Table
  row: Row
  column: number
}

function place(state: EditorState): Place | null {
  if (state.readOnly) return null
  const { head } = state.selection.main
  const at = cellAt(state, head)
  const table = at && readTable(state, head)
  const line = state.doc.lineAt(head).number
  const row = table?.rows.find((r) => r.line === line && r.kind !== 'delimiter')
  return at && table && row ? { table, row, column: at.index } : null
}

/**
 * Changes the table in one step of the history. `caret`: the line and cell to go to, read in the changed document.
 * Refused, with nothing changed, if the result is not a table of `expected` rows and columns.
 */
function commit(
  view: EditorView,
  { table }: Place,
  changes: ChangeSpec[],
  expected: { rows: number; columns: number },
  caret: { line: number; column: number; at: 'start' | 'end' },
): boolean {
  const { state } = view
  const set = state.changes(changes)
  // Read with the caret out of the way: a caret at the end of a cell would count the spaces after it as text.
  const next = state.update({ changes: set, selection: { anchor: 0 } }).state
  // The end of the header's line is in the table, wherever its start moved to.
  const result = readTable(next, next.doc.lineAt(set.mapPos(table.rows[0].from, -1)).to)
  if (!result || result.rows.length !== expected.rows || result.columns !== expected.columns || result.rows[1].count !== expected.columns) return false
  const cells = lineInfo(next, next.doc.line(caret.line).from).cells
  const cell = cells[Math.min(caret.column, cells.length - 1)]
  if (!cell) return false
  view.dispatch({
    changes: set,
    selection: { anchor: caret.at === 'start' ? cell.contentFrom : cell.contentTo },
    annotations: [exactEdit.of(true), isolateHistory.of('full')],
    userEvent: 'input.table',
    scrollIntoView: true,
  })
  return true
}

/** A new column: an empty cell in every row that reaches it, and `---` in the line under the header. */
export const addColumn =
  (side: 'left' | 'right'): Command =>
  (view) => {
    const at = place(view.state)
    if (!at) return false
    const { table, row } = at
    const k = at.column + (side === 'right' ? 1 : 0)
    const delimiter = table.rows[1]
    const padded = /\s-|-\s/.test(view.state.sliceDoc(delimiter.from, delimiter.to))
    const changes: ChangeSpec[] = []
    for (const r of table.rows) {
      // A short row that ends before the new column stays as it is: its missing cells were already empty.
      if (r.count < k) continue
      const cell = r.kind === 'delimiter' ? (padded ? ' --- ' : '---') : '  '
      if (k < r.count) {
        const bar = r.starts[k]
        changes.push(bar >= 0 ? { from: r.from + bar + 1, insert: `${cell}|` } : { from: r.from, insert: `|${cell}|` })
      } else if (r.closed) changes.push({ from: r.from + r.starts[r.count] + 1, insert: `${cell}|` })
      else changes.push({ from: r.to, insert: `|${cell}|` })
    }
    return commit(view, at, changes, { rows: table.rows.length, columns: table.columns + 1 }, { line: row.line, column: k, at: 'start' })
  }

/** Takes the cell of the column out of every row that has it. The last column is never deleted. */
export const deleteColumn: Command = (view) => {
  const at = place(view.state)
  if (!at || at.table.columns <= 1) return false
  const { table, row, column: k } = at
  const changes: ChangeSpec[] = []
  for (const r of table.rows) {
    if (r.count <= k) continue
    const bar = r.starts[k]
    if (r.count === 1) {
      changes.push({ from: r.from, to: r.to, insert: '|  |' })
      continue
    }
    // The last cell of a row without a closing `|`: the one before it now closes the row.
    if (k === r.count - 1 && !r.closed) {
      changes.push({ from: r.from + bar + 1, to: r.to })
      continue
    }
    // The cell and the `|` before it; the first cell of a row without a leading `|`, with the one after it.
    changes.push(bar < 0 ? { from: r.from, to: r.from + r.starts[1] + 1 } : { from: r.from + bar, to: r.from + r.starts[k + 1] })
    // A row of one cell is only read as a table when it ends with `|`.
    if (r.count === 2 && !r.closed) changes.push({ from: r.to, insert: ' |' })
  }
  return commit(view, at, changes, { rows: table.rows.length, columns: table.columns - 1 }, { line: row.line, column: k, at: 'end' })
}

/** An empty row, with the quote marks or indentation of the line it is next to. Never above the header. */
export const addRow =
  (side: 'above' | 'below'): Command =>
  (view) => {
    const at = place(view.state)
    if (!at || (side === 'above' && at.row.kind === 'header')) return false
    const { state } = view
    const { table, row, column } = at
    const line = state.doc.line(row.line)
    const text = `${alignment(state, lineInfo(state, line.from))}|${'  |'.repeat(table.columns)}`
    // Below the header means below the `|---|` line.
    const below = row.kind === 'header' ? state.doc.line(table.rows[1].line) : line
    const change = side === 'above' ? { from: line.from, insert: `${text}\n` } : { from: below.to, insert: `\n${text}` }
    const target = side === 'above' ? row.line : below.number + 1
    return commit(view, at, [change], { rows: table.rows.length + 1, columns: table.columns }, { line: target, column, at: 'start' })
  }

/** Takes out the row and its line break. Never the header. */
export const deleteRow: Command = (view) => {
  const at = place(view.state)
  if (!at || at.row.kind !== 'row') return false
  const { state } = view
  const { table, row, column } = at
  const line = state.doc.line(row.line)
  const change = line.number < state.doc.lines ? { from: line.from, to: line.to + 1 } : { from: state.doc.line(line.number - 1).to, to: line.to }
  const index = table.rows.indexOf(row)
  // The row that takes its place, or the one before (the header, if it was the only one).
  const after = table.rows[index + 1]
  const before = table.rows[index - 1].kind === 'delimiter' ? table.rows[0] : table.rows[index - 1]
  const target = after ? row.line : before.line
  return commit(view, at, [change], { rows: table.rows.length - 1, columns: table.columns }, { line: target, column, at: 'end' })
}

/**
 * Where the caret goes for a right click on a table: the point clicked if it is in the text of a cell, else the start
 * of the cell under the pointer (an empty cell has no text to aim at). Null when the click was not on a row of a
 * table: the space around one is not part of it.
 */
export function tableCaretAt(view: EditorView, event: MouseEvent): number | null {
  const target = event.target instanceof Element && view.contentDOM.contains(event.target) ? event.target : null
  const element = target?.closest('.md-cell') ?? target?.closest('.md-tr')
  if (!element) return null
  const from = view.posAtDOM(element)
  const info = lineInfo(view.state, from)
  const point = view.posAtCoords({ x: event.clientX, y: event.clientY })
  // On the row but between cells (its edges): the cell the pointer is nearest to, on that row.
  const at = point !== null && point >= info.from && point <= info.to ? point : from
  const cell = element.classList.contains('md-cell') ? info.cells.find((c) => c.from <= from && from < c.to) : cellAt(view.state, at) && info.cells[cellAt(view.state, at)!.index]
  if (!cell) return null
  return at >= cell.contentFrom && at <= cell.contentTo ? at : cell.contentFrom
}
