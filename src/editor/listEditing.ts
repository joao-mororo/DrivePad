/**
 * Markdown list editing on plain source text: what Enter, Backspace and Tab do
 * inside a list. Pure functions shared by both editing modes; each returns the
 * single replacement to apply, or null to let the key do its normal job.
 */
export interface TextEdit {
  from: number
  to: number
  insert: string
  /** Selection after the edit. */
  selection: { start: number; end: number }
}

interface Item {
  /** Blockquote markers before the item (`> `), kept as they are. */
  quote: string
  /** Indentation after the quote markers. */
  indent: string
  /** `-`, `*`, `+` or the number. */
  marker: string
  /** `.` or `)` for numbered items. */
  delimiter: string
  gap: string
  /** `[ ] ` / `[x] `, or empty. */
  task: string
  content: string
}

const ITEM = /^((?:[ \t]*>[ ]?)*)([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\](?:[ \t]+|$))?(.*)$/
const RULE = /^[ \t>]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const QUOTE = /^((?:[ \t]*>[ ]?)+)(.*)$/

export function parseItem(line: string): Item | null {
  const m = ITEM.exec(line)
  if (!m || RULE.test(line)) return null
  return { quote: m[1], indent: m[2], marker: m[3] ?? m[4], delimiter: m[5] ?? '', gap: m[6], task: m[7] ?? '', content: m[8] }
}

const markerOf = (item: Item) => item.quote + item.indent + item.marker + item.delimiter + item.gap + item.task
const render = (item: Item) => markerOf(item) + item.content
const ordered = (item: Item) => item.delimiter !== ''

/** Width in columns (tab stops of 4, as CommonMark counts). */
function columns(indent: string): number {
  let n = 0
  for (const ch of indent) n = ch === '\t' ? n + 4 - (n % 4) : n + 1
  return n
}
const contentColumn = (item: Item) => columns(item.indent) + item.marker.length + item.delimiter.length + Math.min(columns(item.gap), 4)

/** Whether the line is inside (or delimits) a fenced code block. */
export function inFence(lines: readonly string[], index: number): boolean {
  let fence: string | null = null
  for (let i = 0; i <= index; i++) {
    const m = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(lines[i])
    if (!m) continue
    if (fence === null) {
      if (m[1][0] === '`' && m[2].includes('`')) continue
      fence = m[1]
      if (i === index) return true
    } else if (m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) {
      fence = null
      if (i === index) return true
    }
  }
  return fence !== null
}

function locate(text: string, pos: number): { lines: string[]; index: number; lineStart: number } {
  const lines = text.split('\n')
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1
  let index = 0
  for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) index++
  return { lines, index, lineStart }
}

/** The next item at the same level as `index`, skipping nested content; null where the list ends. */
function nextSibling(lines: readonly string[], index: number, level: number): number | null {
  for (let i = index + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const item = parseItem(lines[i])
    const depth = columns(item ? item.indent : /^[ \t]*/.exec(lines[i])![0])
    if (depth > level) continue
    return item && depth === level ? i : null
  }
  return null
}

/** The item `index` follows at the same level, or its parent. */
function previousItem(lines: readonly string[], index: number, test: (depth: number) => boolean): number | null {
  for (let i = index - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue
    const item = parseItem(lines[i])
    if (!item) {
      if (/^[ \t]/.test(lines[i])) continue
      // Text at the margin right below an item still belongs to it; after a blank line it ends the list.
      if (i > 0 && lines[i - 1].trim()) continue
      return null
    }
    if (test(columns(item.indent))) return i
    if (columns(item.indent) < 1) return null
  }
  return null
}

/** Renumbers the items after `index` while they follow the old sequence (`1. 1. 1.` and jumps are left alone). */
function renumber(lines: string[], index: number, level: number, expected: number, next: number) {
  for (let i = nextSibling(lines, index, level); i !== null; i = nextSibling(lines, i, level)) {
    const item = parseItem(lines[i])!
    if (!ordered(item) || Number(item.marker) !== expected) return
    lines[i] = render({ ...item, marker: String(next) })
    expected++
    next++
  }
}

/** Smallest replacement that turns one text into the other. */
export function diff(before: string, after: string, start: number, end = start): TextEdit {
  let from = 0
  const max = Math.min(before.length, after.length)
  while (from < max && before[from] === after[from]) from++
  let tail = 0
  while (tail < max - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail), selection: { start, end } }
}

const joined = (lines: readonly string[], upTo: number) => lines.slice(0, upTo).reduce((n, l) => n + l.length + 1, 0)

/**
 * Enter: next item (a new unchecked task in checklists), or leaves the list
 * from an empty item. `separate` also adds the blank line Markdown needs for
 * the next text not to be read as part of the last item (visual mode, where a
 * missing blank line would not be apparent).
 */
export function enter(text: string, pos: number, { separate = false } = {}): TextEdit | null {
  const { lines, index, lineStart } = locate(text, pos)
  const line = lines[index]
  const column = pos - lineStart
  const item = parseItem(line)
  if (!item) {
    const quote = QUOTE.exec(line)
    if (!quote || column < quote[1].length || inFence(lines, index)) return null
    if (quote[2].trim()) {
      const insert = '\n' + quote[1]
      return { from: pos, to: pos, insert, selection: { start: pos + insert.length, end: pos + insert.length } }
    }
    return leave(text, lines, index, lineStart, '', separate)
  }
  if (column < markerOf(item).length || inFence(lines, index)) return null
  if (!item.content.trim()) {
    if (columns(item.indent) > 0) {
      const out = outdentAt(lines, index)
      if (out) return diff(text, lines.join('\n'), joined(lines, index) + lines[index].length)
    }
    return leave(text, lines, index, lineStart, item.quote, separate)
  }

  const level = columns(item.indent)
  const next: Item = { ...item, task: item.task ? '[ ] ' : '', content: item.content.slice(column - markerOf(item).length) }
  if (ordered(item)) {
    const n = Number(item.marker)
    const sibling = nextSibling(lines, index, level)
    const repeated = sibling !== null && parseItem(lines[sibling])!.marker === item.marker
    if (!repeated) {
      next.marker = String(n + 1)
      renumber(lines, index, level, n + 1, n + 2)
    }
  }
  lines[index] = line.slice(0, column)
  lines.splice(index + 1, 0, render(next))
  return diff(text, lines.join('\n'), joined(lines, index + 1) + markerOf(next).length)
}

function leave(text: string, lines: string[], index: number, lineStart: number, keep: string, separate: boolean): TextEdit {
  const insert = separate && index > 0 && lines[index - 1].trim() ? `${keep}\n${keep}` : keep
  const end = lineStart + insert.length
  return { from: lineStart, to: Math.min(text.length, lineStart + lines[index].length), insert, selection: { start: end, end } }
}

/** Backspace right after an item's marker: one level up or, at the first level, out of the list. */
export function backspace(text: string, pos: number, { separate = false } = {}): TextEdit | null {
  const { lines, index, lineStart } = locate(text, pos)
  const item = parseItem(lines[index])
  if (!item || pos - lineStart !== markerOf(item).length || inFence(lines, index)) return null
  if (columns(item.indent) > 0 && outdentAt(lines, index)) {
    return diff(text, lines.join('\n'), joined(lines, index) + markerOf(parseItem(lines[index])!).length)
  }
  const blank = separate && index > 0 && lines[index - 1].trim() ? `${item.quote}\n${item.quote}` : item.quote
  return { from: lineStart, to: pos, insert: blank, selection: { start: lineStart + blank.length, end: lineStart + blank.length } }
}

/**
 * Tab / Shift+Tab on the items touched by the selection, nested items
 * included. Null when the selection does not start in a list; an edit that
 * changes nothing when the item cannot move further.
 */
export function shiftItems(text: string, start: number, end: number, direction: 'in' | 'out'): TextEdit | null {
  const first = locate(text, start)
  const last = locate(text, end)
  const { lines } = first
  if (!parseItem(lines[first.index]) || inFence(lines, first.index)) return null
  // Only line starts change: positions are kept by their distance to the end of the line.
  const startTail = lines[first.index].length - (start - first.lineStart)
  const endTail = last.lines[last.index].length - (end - last.lineStart)

  let i = first.index
  while (i <= last.index) {
    const item = parseItem(lines[i])
    if (!item) {
      i++
      continue
    }
    const level = columns(item.indent)
    const block = blockEnd(lines, i, level)
    if (direction === 'in') indentAt(lines, i)
    else outdentAt(lines, i)
    i = block + 1
  }
  const at = (index: number, tail: number) => joined(lines, index) + Math.max(0, lines[index].length - tail)
  return diff(text, lines.join('\n'), at(first.index, startTail), at(last.index, endTail))
}

/** Last line of the item: its continuation lines and nested items. */
function blockEnd(lines: readonly string[], index: number, level: number): number {
  let end = index
  for (let i = index + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const item = parseItem(lines[i])
    const depth = columns(item ? item.indent : /^[ \t]*/.exec(lines[i])![0])
    if (depth <= level) break
    end = i
  }
  return end
}

/** Moves an item (with everything nested in it) to a level, with the given marker. */
function moveItem(lines: string[], index: number, indent: number, marker: Pick<Item, 'marker' | 'delimiter'>) {
  const item = parseItem(lines[index])!
  const end = blockEnd(lines, index, columns(item.indent))
  const moved: Item = { ...item, ...marker, indent: ' '.repeat(indent) }
  const delta = contentColumn(moved) - contentColumn(item)
  lines[index] = render(moved)
  for (let i = index + 1; i <= end; i++) {
    const m = /^((?:[ \t]*>[ ]?)*)([ \t]*)(.*)$/.exec(lines[i])!
    if (m[3]) lines[i] = m[1] + ' '.repeat(Math.max(0, columns(m[2]) + delta)) + m[3]
  }
}

function indentAt(lines: string[], index: number): boolean {
  const item = parseItem(lines[index])!
  const level = columns(item.indent)
  const previous = previousItem(lines, index, (depth) => depth <= level)
  if (previous === null || columns(parseItem(lines[previous])!.indent) !== level) return false // first item: nothing to nest under
  const target = contentColumn(parseItem(lines[previous])!)
  // Joins the list already nested there, if any.
  const before = previousItem(lines, index, (depth) => depth === target)
  const sibling = before !== null && before > previous ? parseItem(lines[before])! : null
  const marker = sibling
    ? { marker: ordered(sibling) ? String(Number(sibling.marker) + 1) : sibling.marker, delimiter: sibling.delimiter }
    : { marker: ordered(item) ? '1' : item.marker, delimiter: item.delimiter }
  if (ordered(item)) renumber(lines, index, level, Number(item.marker) + 1, Number(item.marker))
  moveItem(lines, index, target, marker)
  return true
}

function outdentAt(lines: string[], index: number): boolean {
  const item = parseItem(lines[index])!
  const level = columns(item.indent)
  if (level === 0) return false
  const parentIndex = previousItem(lines, index, (depth) => depth < level)
  if (parentIndex === null) {
    moveItem(lines, index, 0, item)
    return true
  }
  const parent = parseItem(lines[parentIndex])!
  const parentLevel = columns(parent.indent)
  const marker = { marker: parent.marker, delimiter: parent.delimiter }
  if (ordered(parent)) {
    const n = Number(parent.marker)
    marker.marker = String(n + 1)
    renumber(lines, parentIndex, parentLevel, n + 1, n + 2)
  }
  moveItem(lines, index, parentLevel, marker)
  return true
}
