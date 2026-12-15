import { Annotation, EditorSelection, EditorState, type ChangeSpec, type Extension, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { pendingPairs, settlePending } from './pending'
import { lineInfo, scan, type Span } from './scan'

/**
 * Keeps the caret where text can be written and formatting balanced: marks are
 * invisible in visual mode, so no edit may leave half of one behind.
 */

/** Set by commands that already compute exactly what to change. */
export const exactEdit = Annotation.define<boolean>()

/** The closest position where typing does what it looks like (never before a hidden `# ` or after a hidden `|`). */
export function restingPlace(state: EditorState, pos: number): number {
  let info = lineInfo(state, pos)
  if (info.hidden) {
    pos = info.start
    info = lineInfo(state, pos)
  }
  const at = Math.min(Math.max(pos, info.start), info.end)
  for (const cell of info.cells) {
    if (at >= cell.from && at < cell.contentFrom) return cell.contentFrom
    if (at > cell.contentTo && at < cell.to) return cell.contentTo
  }
  return at
}

const snapSelection = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection) return tr
  const state = tr.startState
  const { ranges } = tr.selection
  const snapped = ranges.map((r) => (r.empty ? EditorSelection.cursor(restingPlace(state, r.head), r.assoc) : r))
  const moved = snapped.some((r, i) => r.head !== ranges[i].head)
  const specs: TransactionSpec[] = []
  const selection = EditorSelection.create(snapped, tr.selection.mainIndex)
  if (moved) specs.push({ selection })

  // Leaving text whose formatting ends in a space: the space goes outside (see pending.ts).
  const { from, to } = selection.main
  const left = pendingPairs(state).some((p) => from < p.open.to || to > p.close.from)
  const settled = left ? settlePending(state) : null
  // Same length, so the selection is still valid as it is.
  if (settled) specs.push({ changes: settled, selection, annotations: exactEdit.of(true) })
  return specs.length ? [tr, ...specs] : tr
})

export interface Deletion {
  changes: ChangeSpec[]
  from: number
}

/**
 * Changes that delete what is *seen* between two positions, optionally typing
 * `insert` in its place: marks whose other half stays are kept, and formatting
 * left with nothing inside goes away.
 */
export function deletion(state: EditorState, from: number, to: number, insert = ''): Deletion {
  const { pairs, atoms } = scan(state, from, to)
  if (!insert) {
    for (let grew = true; grew; ) {
      grew = false
      for (const { open, close } of pairs) {
        if (from <= open.to && to >= close.from && (from > open.from || to < close.to)) {
          from = Math.min(from, open.from)
          to = Math.max(to, close.to)
          grew = true
        }
      }
    }
  }
  if (atoms.some((a) => a.type === 'escape' && a.to === from)) from--

  const kept: (Span & { side: 'open' | 'close'; text: string })[] = []
  for (const { open, close } of pairs) {
    const touches = (s: Span) => s.from < to && s.to > from
    if (touches(open) === touches(close) && !(open.from < from || close.to > to)) continue
    if (touches(open)) kept.push({ ...open, side: 'open', text: state.sliceDoc(open.from, open.to) })
    if (touches(close)) kept.push({ ...close, side: 'close', text: state.sliceDoc(close.from, close.to) })
  }
  kept.sort((a, b) => a.from - b.from)
  // `**a|b** c **d|e**`: the two halves become one, without `****` in the middle.
  if (!insert) {
    for (let i = 0; i + 1 < kept.length; ) {
      if (kept[i].side === 'close' && kept[i + 1].side === 'open' && kept[i].text === kept[i + 1].text) {
        kept.splice(i, 2)
        i = Math.max(0, i - 1)
      } else i++
    }
  }
  const changes: ChangeSpec[] = []
  let at = from
  for (const k of kept) {
    if (k.from > at) changes.push({ from: at, to: k.from })
    at = Math.max(at, k.to)
  }
  if (at < to) changes.push({ from: at, to })
  if (insert) changes.push({ from, insert })
  return { changes, from }
}

/** Text dragged to another place: what it leaves behind is balanced like any other deletion. */
const balanceMoves = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(exactEdit) || !tr.isUserEvent('move')) return tr
  let removed: Span | null = null
  let added: { from: number; insert: string } | null = null
  let count = 0
  tr.changes.iterChanges((from, to, _a, _b, text) => {
    count++
    if (text.length === 0) removed = { from, to }
    else if (from === to) added = { from, insert: text.toString() }
  })
  if (count !== 2 || !removed || !added) return tr
  const { from, to } = removed as Span
  const drop = added as { from: number; insert: string }
  const set = tr.startState.changes([...deletion(tr.startState, from, to).changes, drop])
  const anchor = set.mapPos(drop.from, -1)
  return { changes: set, selection: { anchor, head: anchor + drop.insert.length }, scrollIntoView: true, userEvent: 'move.drop', annotations: exactEdit.of(true) }
})

const balanceDeletions = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(exactEdit) || !(tr.isUserEvent('delete') || tr.isUserEvent('input'))) return tr
  let count = 0
  let change = { from: 0, to: 0, insert: '' }
  tr.changes.iterChanges((from, to, _a, _b, text) => {
    count++
    change = { from, to, insert: text.toString() }
  })
  if (count !== 1 || change.from === change.to) return tr
  const { changes, from } = deletion(tr.startState, change.from, change.to, change.insert)
  const only = changes.length === 1 && !change.insert ? (changes[0] as Span) : null
  if (only ? only.from === change.from && only.to === change.to : changes.length === 2 && change.insert) {
    const first = changes[0] as Span
    if (first.from === change.from && first.to === change.to) return tr // nothing hidden involved
  }
  return {
    changes,
    selection: { anchor: from + change.insert.length },
    scrollIntoView: true,
    userEvent: tr.isUserEvent('delete') ? 'delete' : 'input',
    annotations: exactEdit.of(true),
  }
})

/** After an edit (undo, a change from elsewhere, a mark that became complete) the caret may be inside new markup. */
const snapAfterEdit = EditorView.updateListener.of((u) => {
  if (!u.docChanged || u.view.composing) return
  const { main } = u.state.selection
  if (!main.empty) return
  const at = restingPlace(u.state, main.head)
  if (at !== main.head) u.view.dispatch({ selection: { anchor: at } })
})

export const caretRules: Extension = [snapSelection, balanceMoves, balanceDeletions, snapAfterEdit]
