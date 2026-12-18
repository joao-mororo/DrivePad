import { syntaxTree } from '@codemirror/language'
import { EditorState, RangeSet, StateEffect, StateField, type Extension, type Range, type Text } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { parseAssetAddress } from '@/features/assets/assetReferences'
import { AssetImageWidget, editorWidth } from './assetWidget'
import { pendingField } from './pending'
import { scanToDraw, structureField, type InlineKind, type LineInfo, type Scan, type Span } from './scan'
import { BulletWidget, EmptyCellWidget, ImageWidget, RuleWidget, TaskWidget } from './widgets'

const hide = Decoration.replace({})
const hideLine = Decoration.replace({})
const PAIR_MARK: Record<Exclude<InlineKind, 'link'>, Decoration> = {
  strong: Decoration.mark({ class: 'md-strong' }),
  em: Decoration.mark({ class: 'md-em' }),
  strike: Decoration.mark({ class: 'md-strike' }),
  code: Decoration.mark({ class: 'md-code-inline' }),
}
/** Inclusive: it must also hold a cell whose whole source is hidden. */
const cellMark = Decoration.mark({ class: 'md-cell', inclusive: true })
const rawMark = Decoration.mark({ class: 'md-raw' })
const linkMark = (url: string) => Decoration.mark({ class: 'md-link', attributes: { title: `${url.slice(0, 300)}\nCtrl+clique para abrir` } })

function lineDecoration(info: LineInfo) {
  const classes: string[] = []
  if (info.raw) classes.push('md-raw')
  if (info.heading) classes.push('md-heading', `md-h${info.heading}`)
  if (info.quotes) classes.push('md-quote')
  if (info.listDepth) classes.push('md-li')
  const list = info.prefix.find((p) => p.type === 'list')
  if (list) classes.push('md-li-first')
  if (list?.type === 'list' && list.task?.done) classes.push('md-done')
  if (info.code) classes.push('md-code')
  if (info.code === 'open') classes.push('md-code-open')
  if (info.codeFirst) classes.push('md-code-first')
  if (info.codeLast) classes.push('md-code-last')
  if (info.table) classes.push('md-tr')
  if (info.table === 'header') classes.push('md-th')
  if (!classes.length) return null
  const style = [info.quotes && `--md-quotes:${info.quotes}`, info.listDepth && `--md-depth:${info.listDepth}`].filter(Boolean).join(';')
  return Decoration.line({ class: classes.join(' '), ...(style ? { attributes: { style } } : {}) })
}

const BULLETS = ['•', '◦', '▪']

function imageWidget(url: string, alt: string) {
  const asset = parseAssetAddress(url)
  return asset ? new AssetImageWidget(asset, alt) : new ImageWidget(url, alt)
}

interface Built {
  main: DecorationSet
  cells: DecorationSet
  /** What the caret jumps over, adjacent pieces of the same kind as one. */
  atomic: RangeSet<Decoration>
}

export function buildDecorations(result: Scan, doc: Text): Built {
  const main: Range<Decoration>[] = []
  const cells: Range<Decoration>[] = []
  const atomic: Span[] = []
  const skip = (spans: Span[]) => {
    const sorted = spans.filter((s) => s.to > s.from).sort((a, b) => a.from - b.from || a.to - b.to)
    let last: Span | null = null
    for (const s of sorted) {
      if (last && s.from <= last.to) last.to = Math.max(last.to, s.to)
      else atomic.push((last = { ...s }))
    }
  }
  const inline: Span[] = []

  for (const info of result.lines) {
    if (info.hidden) continue
    const line = lineDecoration(info)
    if (line) main.push(line.range(info.from))
    if (info.raw) continue
    for (const part of info.prefix) {
      if (part.to === part.from) continue
      if (part.type !== 'list') {
        main.push(hide.range(part.from, part.to))
        continue
      }
      const widget = part.task
        ? new TaskWidget(part.task.done)
        : new BulletWidget(/\d/.test(part.marker) ? part.marker : BULLETS[(info.listDepth - 1) % BULLETS.length])
      main.push(Decoration.replace({ widget }).range(part.from, part.to))
    }
    if (info.cells.length) {
      const hidden: Span[] = []
      info.cells.forEach((cell, i) => {
        if (cell.to > cell.from) cells.push(cellMark.range(cell.from, cell.to))
        // Whatever precedes the first cell (quote marks) is already in the prefix.
        if (cell.contentFrom > cell.from) {
          hidden.push({ from: cell.from, to: cell.contentFrom })
          const empty = cell.contentTo <= cell.contentFrom
          main.push((empty ? Decoration.replace({ widget: new EmptyCellWidget(i) }) : hide).range(cell.from, cell.contentFrom))
        }
        const to = i === info.cells.length - 1 ? info.to : cell.to
        if (to > cell.contentTo) {
          hidden.push({ from: cell.contentTo, to })
          main.push(hide.range(cell.contentTo, to))
        }
      })
      skip(hidden)
    } else {
      if (info.end < info.to && info.end >= info.start && info.code !== 'close') {
        main.push(hide.range(info.end, info.to))
        skip([{ from: info.end, to: info.to }])
      }
      skip([{ from: info.from, to: info.start }])
    }
  }

  for (const pair of result.pairs) {
    main.push(hide.range(pair.open.from, pair.open.to), hide.range(pair.close.from, pair.close.to))
    inline.push(pair.open, pair.close)
    const mark = pair.kind === 'link' ? linkMark(pair.url ?? '') : PAIR_MARK[pair.kind]
    if (pair.close.from > pair.open.to) main.push(mark.range(pair.open.to, pair.close.from))
  }
  for (const atom of result.atoms) {
    inline.push(atom)
    if (atom.type === 'escape') main.push(hide.range(atom.from, atom.to))
    else main.push(Decoration.replace({ widget: atom.type === 'rule' ? new RuleWidget() : imageWidget(atom.url, atom.alt) }).range(atom.from, atom.to))
  }
  for (const link of result.bareLinks) main.push(linkMark(link.url).range(link.from, link.to))
  for (const r of result.raw) if (r.to > r.from) main.push(rawMark.range(r.from, r.to))
  skip(inline)

  return {
    // The editor breaks down if something replaced spans a line break. `scan` never asks for it; if it ever did, the source is shown instead.
    main: Decoration.set(main.filter((r) => !r.value.point || r.to <= doc.lineAt(r.from).to), true),
    cells: Decoration.set(cells, true),
    atomic: RangeSet.of(atomic.map((s) => hide.range(s.from, s.to)), true),
  }
}

/** Formats what is on screen; documents of any size cost the same to type in. */
const visibleDecorations = ViewPlugin.fromClass(
  class {
    built: Built
    constructor(view: EditorView) {
      this.built = this.build(view)
    }
    update(u: ViewUpdate) {
      const parsed = syntaxTree(u.startState) !== syntaxTree(u.state)
      if (u.docChanged || u.viewportChanged || u.selectionSet || parsed || u.startState.field(pendingField) !== u.state.field(pendingField)) {
        this.built = this.build(u.view)
      }
    }
    build(view: EditorView): Built {
      const all: Scan = { lines: [], pairs: [], atoms: [], bareLinks: [], raw: [] }
      let covered = -1
      for (const { from, to } of view.visibleRanges) {
        // Ranges can share a line (around what is hidden): read it once.
        const start = Math.max(view.state.doc.lineAt(from).from, covered + 1)
        if (start > to) continue
        const part = scanToDraw(view.state, start, to)
        covered = view.state.doc.lineAt(to).to
        all.lines.push(...part.lines)
        all.pairs.push(...part.pairs)
        all.atoms.push(...part.atoms)
        all.bareLinks.push(...part.bareLinks)
        all.raw.push(...part.raw)
      }
      return buildDecorations(all, view.state.doc)
    }
  },
  {
    provide: (plugin) => [
      EditorView.decorations.of((view) => view.plugin(plugin)?.built.main ?? Decoration.none),
      // Around everything else in the cell, so that a cell is one box.
      EditorView.outerDecorations.of((view) => view.plugin(plugin)?.built.cells ?? Decoration.none),
      EditorView.atomicRanges.of((view) => view.plugin(plugin)?.built.atomic ?? Decoration.none),
    ],
  },
)

/** Lines of pure markup (`|---|`, `===`, closing fences), hidden with their line break. */
const hiddenLines = StateField.define<DecorationSet>({
  create: hiddenLineSet,
  update: (value, tr) => (tr.startState.field(structureField) === tr.state.field(structureField) ? value.map(tr.changes) : hiddenLineSet(tr.state)),
  provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of((view) => view.state.field(field))],
})
function hiddenLineSet(state: EditorState): DecorationSet {
  return Decoration.set(state.field(structureField).hidden.map((h) => hideLine.range(h.from, h.to)), true)
}

/** The match shown by the find bar: the caret is in the bar, so the editor has no visible selection. */
export const setFindMatch = StateEffect.define<Span | null>()
const findMatch = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setFindMatch)) return e.value && e.value.to > e.value.from ? Decoration.set(Decoration.mark({ class: 'md-match' }).range(e.value.from, e.value.to)) : Decoration.none
    }
    return tr.docChanged || tr.selection ? Decoration.none : value
  },
  provide: (field) => EditorView.decorations.from(field),
})

export const markdownDecorations: Extension = [structureField, pendingField, hiddenLines, visibleDecorations, findMatch, editorWidth]
