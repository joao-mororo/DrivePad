/**
 * Words of a note's text, for the status bar: what `Intl.Segmenter` (pt-BR) calls word-like, so punctuation,
 * Markdown symbols, spaces and lone emojis do not count. Where an inline link or image points
 * (`[texto](https://…)`, `![foto](asset:…)`) is syntax, not text: it is left out; the link's text counts. So are
 * the number of an ordered list item (`1.`) and the box of a task (`[x]`).
 *
 * Without `Intl.Segmenter` (browsers older than the ones the app targets): runs of letters and numbers.
 */
const DESTINATION = /\]\([^()\s]*(?:\s+(?:"[^"]*"|'[^']*'))?\)/g
const LIST_MARKER = /^\s*(?:>\s*)*(?:\d+[.)]\s+(?:\[[ xX]\]\s+)?|[-*+]\s+\[[ xX]\]\s+)/
const FALLBACK = /[\p{L}\p{N}][\p{L}\p{M}\p{N}_'’]*/gu

let segmenter: Intl.Segmenter | null | undefined

function countPiece(piece: string): number {
  const text = piece.includes('](') ? piece.replace(DESTINATION, ']') : piece
  segmenter ??= typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('pt-BR', { granularity: 'word' }) : null
  if (!segmenter) return text.match(FALLBACK)?.length ?? 0
  let words = 0
  for (const segment of segmenter.segment(text)) if (segment.isWordLike) words++
  return words
}

/**
 * The segmenter takes much longer than linear time on long strings (over 1 s for 100 KB), so the text is
 * counted in pieces: lines, and long lines cut at a space (no word goes across one).
 */
const PIECE = 1000
function* pieces(text: string) {
  for (const whole of text.split('\n')) {
    const line = whole.replace(LIST_MARKER, '')
    let start = 0
    while (line.length - start > PIECE) {
      let end = line.lastIndexOf(' ', start + PIECE)
      if (end <= start) end = line.indexOf(' ', start + PIECE)
      if (end === -1) break
      yield line.slice(start, end)
      start = end
    }
    yield line.slice(start)
  }
}

/**
 * A counter that remembers its last text's pieces: as one types, only the piece that changed is
 * counted again (a few milliseconds for 1 MB).
 */
export function createWordCounter(): (text: string) => number {
  let known = new Map<string, number>()
  let lastText: string | null = null
  let lastCount = 0
  return (text) => {
    if (text === lastText) return lastCount
    const next = new Map<string, number>()
    let total = 0
    for (const piece of pieces(text)) {
      let words = next.get(piece) ?? known.get(piece)
      if (words === undefined) words = countPiece(piece)
      next.set(piece, words)
      total += words
    }
    known = next
    lastText = text
    lastCount = total
    return total
  }
}

export const countWords = (text: string) => createWordCounter()(text)
