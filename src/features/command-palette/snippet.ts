import { normalize } from '@/features/notes/searchNotes'
import { formatOf } from '@/features/notes/noteRules'
import type { Note } from '@/types/note'
import { sourceIndex } from './match'

/** Terms this close to each other are shown in the same piece of text. */
const SPAN = 80
const BEFORE = 30
const LENGTH = 120
/** A very common letter in a very long note: no need to look at every one of them. */
const PLACES_MAX = 5000
/** In the Markdown source, addresses and marks may be between words that are read together. */
const SOURCE_SPAN = 300
/** How much of the source around a place is made readable. */
const AROUND = 1500
/** Up to this size, the whole text is made readable if that is what it takes. */
const WHOLE_MAX = 200_000

const FENCE = /^[^\S\n]*(?:>[^\S\n]*)*(`{3,}|~{3,})/
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The repetitions have a limit: no text, however odd, takes long. */
function plainInline(text: string): string {
  return text
    .replace(/!?\[([^[\]]{0,500})\](?:\([^()]{0,2000}(?:\([^()]{0,500}\)[^()]{0,500})?\)|\[[^[\]]{0,200}\])/g, '$1')
    .replace(/<((?:https?:\/\/|mailto:)[^<>\s]{1,2000})>/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/(?<!\\)(\*{1,3}|~~)(?=\S)([^*~]{1,500})(?<=[^\s\\])\1/g, '$2')
    .replace(/(?<!\\)(\*{1,3}|~~)(?=\S)([^*~]{1,500})(?<=[^\s\\])\1/g, '$2') // one inside the other
    .replace(/(?<![\p{L}\p{N}_\\])(_{1,3})(?=\S)([^_]{1,500})(?<=[^\s\\])\1(?![\p{L}\p{N}_])/gu, '$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1')
}

/** The mark of the code block that is open at the end of the text, if any. */
function openFence(markdown: string): string | null {
  let fence: string | null = null
  for (const [, mark] of markdown.matchAll(new RegExp(FENCE, 'gm'))) {
    if (fence === null) fence = mark
    else if (mark.startsWith(fence)) fence = null
  }
  return fence
}

/** What the reader sees of a Markdown text, in a single line. Code is kept as it is. `fence`: it starts inside that code block. */
export function plainText(markdown: string, fence: string | null = null): string {
  const lines: string[] = []
  for (const line of markdown.split('\n')) {
    const mark = FENCE.exec(line)?.[1]
    if (fence !== null) {
      if (mark?.startsWith(fence)) fence = null
      else lines.push(line)
      continue
    }
    if (mark) {
      fence = mark
      continue
    }
    if (/^[\s|:*_=-]+$/.test(line)) continue // rules, and the line under the headings of a table
    let text = line.replace(/^\s*(?:>\s?)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)?/, '')
    if (text.startsWith('|')) text = text.replace(/^\||\|\s*$/g, '').replace(/(?<!\\)\|/g, ' · ')
    if (!/[[*_~<\\`]/.test(text)) {
      lines.push(text)
      continue
    }
    // Between backticks nothing else has a meaning.
    lines.push(text.split(/(`[^`]+`)/).map((part, i) => (i % 2 === 1 ? part.slice(1, -1) : plainInline(part))).join(''))
  }
  return oneLine(lines.join('\n'))
}

interface Place {
  from: number
  to: number
  /** How many of the terms are there. */
  terms: number
}

/** The first group with most of the terms, at least one of them `required`. Null if none of those is in the text. */
function bestPlace(text: string, terms: readonly string[], required: ReadonlySet<string>, span: number): Place | null {
  const phrase = terms.join(' ')
  const together = terms.length > 1 ? text.indexOf(phrase) : -1
  if (together !== -1) return { from: together, to: together + phrase.length, terms: terms.length }
  const next = terms.map((term) => text.indexOf(term))
  const last = terms.map(() => -1)
  const possible = next.filter((at) => at !== -1).length
  let best: Place | null = null
  for (let n = 0; n < PLACES_MAX && (best?.terms ?? 0) < possible; n++) {
    let i = -1
    for (let t = 0; t < terms.length; t++) if (next[t] !== -1 && (i === -1 || next[t] < next[i])) i = t
    if (i === -1) break
    const at = (last[i] = next[i])
    next[i] = text.indexOf(terms[i], at + terms[i].length)
    const near = terms.flatMap((term, t) => (last[t] !== -1 && last[t] >= at - span ? [{ term, at: last[t] }] : []))
    if (near.length <= (best?.terms ?? 0) || !near.some(({ term }) => required.has(term))) continue
    best = { from: Math.min(...near.map((p) => p.at)), to: Math.max(...near.map((p) => p.at + p.term.length)), terms: near.length }
  }
  if (best) return best
  // Only far beyond the limit.
  for (const term of required) {
    const at = text.indexOf(term)
    if (at !== -1) return { from: at, to: at + term.length, terms: 1 }
  }
  return null
}

/** A short piece, without cutting words when there is a space nearby. */
function cut(text: string, { from, to }: Place, { more = false, moreAfter = false } = {}): string {
  let start = Math.max(0, from - BEFORE)
  if (start > 0) {
    const space = text.indexOf(' ', start)
    if (space !== -1 && space < from) start = space + 1
    else if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--
  }
  let end = Math.max(to, Math.min(text.length, start + LENGTH))
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end)
    if (space >= to) end = space
    else if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++
  }
  return (start > 0 || more ? '…' : '') + text.slice(start, end).trim() + (end < text.length || moreAfter ? '…' : '')
}

/** From a position in the normalized text to the same one in the source. */
function inSource(source: string, folded: string, at: number, length: number): number {
  // Almost always the same: accented letters become plain ones, one for one.
  if (source.length === folded.length && normalize(source.slice(at, at + length)) === folded.slice(at, at + length)) return at
  return sourceIndex(source, at)
}

/**
 * A short readable piece of the note around what was searched for. `folded` is its normalized
 * content, which the search already has: only what is around the place found in it is worked on,
 * however long the note. `required`: the terms that are only in the content, and so what there is to show.
 */
export function snippetOf(note: Note, folded: string, terms: readonly string[], required: ReadonlySet<string>): string | null {
  const source = note.content
  const markdown = formatOf(note) === 'markdown'
  let found = required.size > 0 ? bestPlace(folded, terms, required, SPAN) : null
  if (!found) return null
  if (markdown && found.terms < terms.length) {
    const wider = bestPlace(folded, terms, required, SOURCE_SPAN)
    if (wider && wider.terms > found.terms) found = wider
  }
  const from = inSource(source, folded, found.from, found.to - found.from)

  // Whole lines, if they are not too long.
  let start = Math.max(0, from - AROUND)
  if (start > 0) {
    const line = source.indexOf('\n', start) + 1
    if (line > 0 && line <= from) start = line
  }
  const end = Math.min(source.length, from + AROUND)
  const around = { more: start > 0, moreAfter: end < source.length }
  const read = (text: string, limits?: typeof around) => {
    const place = bestPlace(normalize(text), terms, required, SPAN)
    return place && cut(text, { ...place, from: sourceIndex(text, place.from), to: sourceIndex(text, place.to) }, limits)
  }
  const piece = source.slice(start, end)
  if (!markdown) return read(oneLine(piece), around)
  return (
    read(plainText(piece, openFence(source.slice(0, start))), around) ??
    // Only in what the reader does not see there, like the address of a link: it may be visible
    // somewhere else. If not, it is shown as it was written.
    (source.length <= WHOLE_MAX ? read(plainText(source)) : null) ??
    read(oneLine(piece), around)
  )
}
