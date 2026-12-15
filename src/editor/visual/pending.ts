import { StateEffect, StateField, type EditorState, type Transaction } from '@codemirror/state'
import { pairsAround, type InlineKind, type Pair } from './scan'

/**
 * `**word **` is not bold in Markdown: a closing mark cannot follow a space.
 * While someone types a phrase in bold that happens after every word, so the
 * formatting being edited is remembered here until the caret leaves it (then
 * the space is moved outside, see `settlePending`).
 */
const FRAGILE = new Set<InlineKind>(['strong', 'em', 'strike'])

export const pendingField = StateField.define<readonly Pair[]>({
  create: () => [],
  update(value, tr) {
    if (!tr.docChanged) {
      if (!tr.selection || value.length === 0) return value
      const { from, to } = tr.newSelection.main
      const kept = value.filter((p) => p.open.to <= from && p.close.from >= to)
      return kept.length === value.length ? value : kept
    }
    // Typing only: changes from elsewhere (sync, another note) and undo are shown as they are.
    if (!tr.isUserEvent('input') && !tr.isUserEvent('delete')) return []
    const head = tr.newSelection.main.head
    const next: Pair[] = []
    for (const pair of pairsAround(tr.startState, tr.startState.selection.main.from, tr.startState.selection.main.to)) {
      if (!FRAGILE.has(pair.kind)) continue
      const moved = mapPair(pair, tr)
      if (!moved || head < moved.open.to || head > moved.close.from) continue
      const text = tr.newDoc.sliceString(moved.open.to, moved.close.from)
      // Marks at the edge belong to inner formatting (`***word ***`), which passes its space on to this one.
      if (text && !text.includes('\n') && /^[*~_]*\s|\s[*~_]*$/.test(text)) next.push(moved)
    }
    return next
  },
})

function mapPair(pair: Pair, tr: Transaction): Pair | null {
  const openFrom = tr.changes.mapPos(pair.open.from, -1)
  const closeFrom = tr.changes.mapPos(pair.close.from, 1)
  const open = { from: openFrom, to: openFrom + pair.open.to - pair.open.from }
  const close = { from: closeFrom, to: closeFrom + pair.close.to - pair.close.from }
  const same = (a: { from: number; to: number }, b: { from: number; to: number }) =>
    b.to <= tr.newDoc.length && tr.startState.sliceDoc(a.from, a.to) === tr.newDoc.sliceString(b.from, b.to)
  return open.to <= close.from && same(pair.open, open) && same(pair.close, close) ? { ...pair, open, close } : null
}

export const pendingPairs = (state: EditorState): readonly Pair[] => state.field(pendingField, false) ?? []

/**
 * The same text with the spaces at the edges of unfinished formatting moved
 * outside of it (`**word **` → `**word** `). Lengths do not change, so every
 * position outside the formatting stays valid.
 */
export function settlePending(state: EditorState): { from: number; to: number; insert: string } | null {
  const pending = pendingPairs(state)
  if (pending.length === 0) return null
  const from = Math.min(...pending.map((p) => p.open.from))
  const to = Math.max(...pending.map((p) => p.close.to))
  let text = state.sliceDoc(from, to)
  // Innermost first: the space it gives away is then passed on by the outer one.
  const ordered = [...pending].sort((a, b) => b.open.from - a.open.from)
  for (const { open, close } of ordered) {
    const [a, b, c, d] = [open.from - from, open.to - from, close.from - from, close.to - from]
    const content = text.slice(b, c)
    const core = content.trim()
    const lead = content.length - content.trimStart().length
    const tail = core ? content.length - content.trimEnd().length : 0
    const marked = core ? text.slice(a, b) + core + text.slice(c, d) : ''
    const spaced = core ? content.slice(0, lead) + marked + content.slice(content.length - tail) : content.padEnd(d - a)
    text = text.slice(0, a) + spaced + text.slice(d)
  }
  return text === state.sliceDoc(from, to) ? null : { from, to, insert: text }
}

/** Formatting chosen with nothing selected: applied to the next text typed. */
export const setStoredMarks = StateEffect.define<readonly InlineKind[]>()
export const storedMarksField = StateField.define<readonly InlineKind[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setStoredMarks)) return effect.value
    return value.length && (tr.docChanged || tr.selection) ? [] : value
  },
})
