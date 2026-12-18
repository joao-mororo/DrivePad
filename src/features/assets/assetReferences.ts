import { REFERENCE_MAX_WIDTH } from './assetLimits'

/**
 * Images kept by DrivePad, as they are written in Markdown notes:
 *
 *     ![Description](drivepad-asset:<uuid>#w=400)
 *
 * This only reads. The text of a note is never changed here, whatever it says.
 */
export const ASSET_SCHEME = 'drivepad-asset:'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface AssetAddress {
  assetId: string
  /** How wide it is shown, in CSS pixels; null = its own size. The file is never changed. */
  width: number | null
}

export interface AssetReference extends AssetAddress {
  alt: string
  /** The whole `![…](…)` in the text. */
  from: number
  to: number
  /** The description, as written, between the brackets. */
  altFrom: number
  altTo: number
}

/**
 * Null when it is not the address of an asset. A width that makes no sense is
 * left out, and so is anything else after the `#`: the image is still that
 * one, and must not count as unused or go missing because of it.
 */
export function parseAssetAddress(address: string): AssetAddress | null {
  if (!address.startsWith(ASSET_SCHEME)) return null
  const [id, ...options] = address.slice(ASSET_SCHEME.length).split('#')
  if (!UUID.test(id)) return null
  const raw = new URLSearchParams(options.join('#')).get('w') ?? ''
  const width = /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : null
  return { assetId: id.toLowerCase(), width: width !== null && width <= REFERENCE_MAX_WIDTH ? width : null }
}

/** Longer descriptions are not looked through: no text, however odd, takes long. */
const ALT_MAX_LENGTH = 10_000
/** From the address to the end of the image. A title after the address is allowed, as in any Markdown image. */
const ADDRESS = /(<?)(drivepad-asset:[^\s()<>]*)(>?)(?:[ \t]+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))?[ \t]*\)/y

/**
 * Every reference in a Markdown text, in order. Like in the visual editor (scan.ts), only images
 * in a single line. What is in code (between backticks, in a fenced block or in one indented by
 * four spaces) is text about a reference, not one. Nor is there Markdown in an HTML block or comment.
 */
export function findAssetReferences(markdown: string): AssetReference[] {
  const found: AssetReference[] = []
  let code: { from: number; to: number }[] | null = null
  // In nearly every note there is nothing to look for, and this is all that is done.
  for (let at = markdown.indexOf(ASSET_SCHEME); at !== -1; at = markdown.indexOf(ASSET_SCHEME, at + 1)) {
    const start = markdown[at - 1] === '<' ? at - 1 : at
    ADDRESS.lastIndex = start
    const match = ADDRESS.exec(markdown)
    if (!match || (match[1] === '') !== (match[3] === '')) continue
    const address = parseAssetAddress(match[2])
    if (!address) continue
    let bracket = start - 1
    while (markdown[bracket] === ' ' || markdown[bracket] === '\t') bracket--
    if (markdown[bracket] !== '(' || markdown[bracket - 1] !== ']') continue
    const altTo = bracket - 1
    const altFrom = openingBracket(markdown, altTo) + 1
    const from = altFrom - 2
    if (altFrom === 0 || markdown[from] !== '!' || isEscaped(markdown, from)) continue
    const to = start + match[0].length
    code ??= codeRanges(markdown)
    // Code inside the description is fine.
    if (code.some((range) => range.from < to && range.to > from && (range.from < altFrom || range.to > altTo))) continue
    found.push({ ...address, alt: markdown.slice(altFrom, altTo).replace(/\\([!-/:-@[-`{-~])/g, '$1'), from, to, altFrom, altTo })
  }
  return found
}

/** The `[` that the `]` at this position closes, in the same line. -1 if there is none. */
function openingBracket(text: string, closing: number): number {
  let depth = 1
  for (let i = closing - 1; i >= 0 && i >= closing - ALT_MAX_LENGTH && text[i] !== '\n'; i--) {
    if ((text[i] !== '[' && text[i] !== ']') || isEscaped(text, i)) continue
    depth += text[i] === ']' ? 1 : -1
    if (depth === 0) return i
  }
  return -1
}

function isEscaped(text: string, at: number): boolean {
  let slashes = 0
  while (text[at - 1 - slashes] === '\\') slashes++
  return slashes % 2 === 1
}

/** A list item: how far in its text is, from where the item begins. */
interface Item {
  width: number
  ordered: boolean
}

const FENCE = /^(`{3,}(?!.*`)|~{3,})/

const EMPTY_LINE = /^[ \t]*$/
/**
 * The HTML that makes a block: how its first line begins, and the line it ends with (an empty one is
 * no longer part of it). The same list as the parser of the visual editor; any other HTML is in the
 * middle of text. The last one, a tag of any kind alone in its line, cannot interrupt a paragraph.
 */
const HTML_BLOCKS: readonly (readonly [begins: RegExp, ends: RegExp])[] = [
  [/^<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Z]/, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
  [/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i, EMPTY_LINE],
  [/^(?:<\/[a-z][\w-]*\s*>|<[a-z][\w-]*(?:\s+[a-z:_][\w-.]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*>)\s*$/i, EMPTY_LINE],
]

const HAS_PIPE = /^(?:\\.|[^\\|])*\|/
/** The line under the header of a table. */
const TABLE_DELIMITER = /^(?:\s*>)*(?:\s*\|)?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/

/** The cells of a line of a table: what is between pipes, without the empty ends. */
function tableCells(line: string): { from: number; to: number }[] {
  const cells: { from: number; to: number }[] = []
  let from = 0
  for (let i = 0; i <= line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) i++
    else if (i === line.length || line[i] === '|') {
      if ((from > 0 && i < line.length) || line.slice(from, i).trim()) cells.push({ from, to: i })
      from = i + 1
    }
  }
  return cells
}

/**
 * Tells, line by line, what is not text, for being in a fenced block, in one indented by four columns
 * or in one of HTML, and where paragraphs begin. All of it depends on the quotes and list items a line is in, so these are
 * followed as the parser of the visual editor does. In particular:
 * - a fenced or HTML block ends with the quote or the item it is in, closed or not;
 * - there is no Markdown in an HTML block, fences included;
 * - an indented line is code only if there is no paragraph to continue, and the four columns are
 *   counted from where the text of its item or quote starts;
 * - a table is a paragraph whose second line has as many cells as the first one, all of hyphens. It
 *   may begin right after other text.
 */
function blockReader() {
  /** What the line before was in, from the outside in: quotes and list items. */
  const containers: ('>' | Item)[] = []
  let paragraph = false
  /** The last line was only the marker of an item: if this one is empty, the item is over. */
  let emptyItem = false
  let fence: string | null = null
  /** In an HTML block: what it ends with. */
  let html: RegExp | null = null
  /** In an indented block: the column its first line set, which the next ones are measured by. */
  let codeColumn: number | null = null
  /** In a paragraph, the cells its first line would have as the header of a table. Null: it has no pipes. */
  let header: number | null = null
  let second = false
  const begin = (text: string) => {
    header = HAS_PIPE.test(text) ? tableCells(text).length : null
    second = true
  }
  const goOn = (text: string) => {
    const delimiter = second && header !== null && /^[-:|]/.test(text) && TABLE_DELIMITER.test(text) && tableCells(text).length === header
    second = false
    return delimiter ? 'table' : 'text'
  }
  /**
   * `text`: more of the paragraph of the line before. `table`: the same, which makes it a table.
   * `underline`: the same, which makes it a heading. `new`: anything else.
   */
  return (line: string, next: string): 'code' | 'text' | 'table' | 'underline' | 'new' => {
    let at = 0
    let column = 0
    let base = 0
    const skipSpace = () => {
      for (; /[^\S\n]/.test(line[at] ?? ''); at++) column += line[at] === '\t' ? 4 - (column % 4) : 1
      return column - base
    }
    const skipQuote = () => {
      at++
      base = ++column
      if (line[at] === ' ') base++
    }
    const blank = line.trim() === ''
    if (blank && emptyItem) containers.pop()
    emptyItem = false
    let inside = 0
    for (; inside < containers.length; inside++) {
      const container = containers[inside]
      skipSpace()
      if (container === '>') {
        if (line[at] !== '>') break
        skipQuote()
        // In a quote that goes on, a tab after the mark is all part of it.
        if (line[at] === '\t') base += 4 - (column % 4)
      } else if (blank || at === line.length || column - base >= container.width) base += container.width
      else break
    }
    if (fence) {
      if (inside === containers.length) {
        const run = skipSpace() < 4 ? line.slice(at).trimEnd() : ''
        if (run.length >= fence.length && run === fence[0].repeat(run.length)) fence = null
        return 'code'
      }
      fence = null
    }
    if (html) {
      const ends = html.test(line)
      const goesOn = inside === containers.length && !(ends && html === EMPTY_LINE)
      if (ends || !goesOn) html = null
      if (goesOn) return 'code'
    }
    if (codeColumn !== null) {
      if (inside === containers.length) {
        skipSpace()
        if (at === line.length) return 'new'
        if (column >= codeColumn) return 'code'
      }
      codeColumn = null
    }
    let opened = false
    for (;;) {
      const indent = skipSpace()
      if (at === line.length) {
        // An empty line, or an item or quote with nothing in it yet.
        if (!opened) containers.length = inside
        // A block may begin with spaces alone.
        else if (indent >= 4) codeColumn = base + 4
        paragraph = false
        return 'new'
      }
      if (indent >= 4) {
        if (paragraph && !opened) return goOn(line.slice(at))
        if (!opened) containers.length = inside
        paragraph = false
        codeColumn = base + 4
        return 'code'
      }
      const rest = line.slice(at)
      const open = (container: '>' | Item) => {
        if (!opened) containers.length = inside
        opened = true
        containers.push(container)
      }
      if (rest[0] === '>') {
        open('>')
        skipQuote()
        continue
      }
      const rule = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(rest)
      const marker = rule ? null : /^(?:[-*+]|(\d{1,9})[.)])(?=\s|$)/.exec(rest)
      const ordered = marker?.[1] !== undefined
      // In the middle of a paragraph, outside lists of the same kind, only these begin one.
      const interrupts = !paragraph || opened || containers.some((c) => c !== '>' && c.ordered === ordered) || (rest.trim() !== marker?.[0] && (!ordered || marker[1] === '1'))
      if (marker && interrupts) {
        at += marker[0].length
        column += marker[0].length
        const text = column + 1
        emptyItem = at + 1 >= line.length
        skipSpace()
        // With more space than that, it is the item that begins with code.
        const start = at === line.length || column - text >= 4 ? text : column
        open({ width: start - base, ordered })
        base = start
        continue
      }
      const underline = paragraph && !opened && inside === containers.length && /^(?:=+|-+)[ \t]*$/.test(rest)
      fence = FENCE.exec(rest)?.[1] ?? null
      const tag = rest[0] === '<' ? HTML_BLOCKS.slice(0, paragraph && !opened ? -1 : undefined).find(([begins]) => begins.test(rest)) : undefined
      if (tag && !tag[1].test(line)) html = tag[1]
      const notText = fence !== null || tag !== undefined
      const alone = notText || rule || underline || /^#{1,6}(?:\s|$)/.test(rest)
      // Text right after a paragraph belongs to it, even without the marks of its quote or the indentation of its item.
      if (!opened && (alone || !paragraph)) containers.length = inside
      const continues = paragraph && !opened && !alone
      paragraph = !alone
      if (notText) return 'code'
      if (underline) return 'underline'
      if (continues) {
        if (header !== null || !HAS_PIPE.test(rest) || !TABLE_DELIMITER.test(next)) return goOn(rest)
        // The next line is measured from the same place as this one.
        let start = 0
        for (let width = 0; start < line.length && width < base; start++) width += line[start] === '\t' ? 4 - (width % 4) : 1
        if (tableCells(rest).length !== tableCells(next.slice(start)).length) return goOn(rest)
        containers.length = inside
      }
      begin(rest)
      return 'new'
    }
  }
}

/** Fenced, indented and HTML blocks, HTML comments, and what is between backticks. */
function codeRanges(markdown: string): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = []
  /**
   * In one paragraph, a run of backticks is closed by the next one of the same length, and an HTML
   * comment by the first `-->`. Whichever begins first is the one that counts; never closed, it is text.
   */
  const inline = (from: number, to: number) => {
    const text = markdown.slice(from, to)
    const marks = [...text.matchAll(/`+|<!--/g)].map((mark) => ({ at: mark.index, length: mark[0].length, comment: mark[0] === '<!--' }))
    const unclosed = new Set<number | 'comment'>()
    let done = 0
    marks.forEach(({ at, length, comment }, i) => {
      // What is left of a run after an escaped backtick opens nothing either, for the visual editor.
      if (at < done || unclosed.has(comment ? 'comment' : length) || isEscaped(text, at)) return
      let end = -1
      if (comment) {
        // `<!-->` and `<!--->` are whole comments.
        const close = /^-?>/.exec(text.slice(at + length, at + length + 2))?.[0] ?? '-->'
        const closeAt = text.indexOf(close, at + length)
        if (closeAt !== -1) end = closeAt + close.length
      } else {
        let next = i + 1
        while (next < marks.length && (marks[next].comment || marks[next].length !== length)) next++
        if (next < marks.length) end = marks[next].at + length
      }
      if (end === -1) unclosed.add(comment ? 'comment' : length)
      else {
        ranges.push({ from: from + at, to: from + end })
        done = end
      }
    })
  }
  const read = blockReader()
  let code: { from: number; to: number } | null = null
  let paragraph = 0
  let table = false
  /** Each cell of a table is on its own: nothing that begins in one ends in another. */
  const finish = (to: number) => {
    if (!table) return inline(paragraph, to)
    table = false
    let from = paragraph
    for (const line of markdown.slice(paragraph, to).split('\n')) {
      for (const cell of tableCells(line)) inline(from + cell.from, from + cell.to)
      from += line.length + 1
    }
  }
  let at = 0
  const lines = markdown.split('\n')
  for (const [i, line] of lines.entries()) {
    const kind = read(line, lines[i + 1] ?? '')
    const end = at + line.length
    if (kind === 'table') table = true
    else if (kind !== 'text') {
      if (kind === 'underline') table = false
      finish(at)
      paragraph = at
    }
    if (kind === 'code') {
      // Lines in a row are one range: a long block costs no more than a short one.
      if (code) code.to = end
      else ranges.push((code = { from: at, to: end }))
      paragraph = end
    } else code = null
    at = end + 1
  }
  finish(markdown.length)
  return ranges
}

/**
 * The text with each reference replaced by its description, for searching. Spaces
 * take the place of the rest: every position is the same as in the original.
 */
export function blankAssetReferences(markdown: string): string {
  let result = ''
  let at = 0
  for (const { from, to, altFrom, altTo } of findAssetReferences(markdown)) {
    result += markdown.slice(at, from) + ' '.repeat(altFrom - from) + markdown.slice(altFrom, altTo) + ' '.repeat(to - altTo)
    at = to
  }
  return at === 0 ? markdown : result + markdown.slice(at)
}
