// @vitest-environment jsdom
import { undo, redo } from '@codemirror/commands'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountVisual } from '@/test/visualEditor'
import { diagramBlocks } from './mermaid'
import type { DiagramTheme } from './mermaidRender'

// Mermaid itself needs a real browser to measure text: here it is replaced by a drawing that shows which code it got.
const rendered: { code: string; theme: DiagramTheme }[] = []
const network = vi.hoisted(() => ({ offline: false }))
vi.mock('./mermaidRender', async (original) => {
  const real = await original<typeof import('./mermaidRender')>()
  return {
    ...real,
    cachedDiagram: () => undefined,
    renderDiagram: async (code: string, theme: DiagramTheme) => {
      rendered.push({ code, theme })
      await Promise.resolve()
      if (network.offline) return { error: 'Os diagramas ainda não estão disponíveis sem internet.', offline: true }
      if (code.includes('ERRO')) return { error: 'Parse error on line 2' }
      return { svg: `<svg data-code="${encodeURIComponent(code)}" data-theme="${theme}"><text>${code.split('\n')[0]}</text></svg>` }
    },
  }
})

type Editor = ReturnType<typeof mountVisual>
const open: Editor[] = []
const mount = (marked: string) => {
  const editor = mountVisual(marked)
  open.push(editor)
  return editor
}
beforeEach(() => {
  rendered.length = 0
  network.offline = false
})
afterEach(() => {
  for (const e of open.splice(0)) e.destroy()
  document.body.replaceChildren()
  document.documentElement.classList.remove('dark')
})

const FLOW = 'flowchart TD\n    A[Aplicação] --> B[Dashboard]\n    A --> C[Diário]\n    A --> D[Humor]'
const SEQUENCE = 'sequenceDiagram\n    Alice->>Bob: Olá'
const block = (code: string, fence = '```') => `${fence}mermaid\n${code}\n${fence}`

const diagrams = (e: Editor) => e.$('.md-diagram')
/** Code each drawn diagram shows, once drawn. */
const drawnCodes = (e: Editor) => diagrams(e).map((d) => decodeURIComponent(d.querySelector('svg')?.getAttribute('data-code') ?? ''))
const settle = (_e: Editor, check: () => void) => vi.waitFor(check, { timeout: 2000, interval: 10 })
const click = (el: HTMLElement) => el.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))

describe('recognition', () => {
  it('a mermaid block is drawn in place of its code, the text untouched', async () => {
    const text = `Antes\n\n${block(FLOW)}\n\nDepois`
    const e = mount(`|${text}`)
    expect(e.text).toBe(text)
    expect(diagrams(e)).toHaveLength(1)
    expect(e.$('.md-diagram-preview')).toHaveLength(0)
    expect(e.shown).toEqual(['Antes', '', '', 'Depois'])
    await settle(e, () => expect(drawnCodes(e)).toEqual([FLOW]))
  })

  it('also with ~~~ fences, any letter case and words after the name', async () => {
    const e = mount(`|x\n\n${block('pie\n    "a" : 1', '~~~')}\n\n\`\`\`Mermaid title\ngraph LR\n  a --> b\n\`\`\`\n`)
    expect(diagramBlocks(e.view.state).map((b) => b.code)).toEqual(['pie\n    "a" : 1', 'graph LR\n  a --> b'])
    await settle(e, () => expect(drawnCodes(e)).toHaveLength(2))
  })

  it('other code blocks stay code', () => {
    const e = mount('|x\n\n```js\nconst a = 1\n```\n\n```\nflowchart TD\n```\n\n    indented\n')
    expect(diagrams(e)).toHaveLength(0)
    expect(e.shown).toContain('const a = 1')
    expect(e.shown).toContain('flowchart TD')
  })

  it('an unclosed block is code until it is closed', () => {
    const e = mount('|x\n\n```mermaid\nflowchart TD\n  A --> B')
    expect(diagrams(e)).toHaveLength(0)
    expect(e.shown).toContain('flowchart TD')
    e.view.dispatch({ changes: { from: e.text.length, insert: '\n```\n\nfim' } })
    expect(diagrams(e)).toHaveLength(1)
  })

  it('an empty block stays code, where the diagram can be written', () => {
    const e = mount('|x\n\n```mermaid\n\n```\n')
    expect(diagrams(e)).toHaveLength(0)
  })

  it('inside a quote or a list it stays code (its marks would be hidden)', () => {
    const e = mount('|x\n\n> ```mermaid\n> graph LR\n> ```\n\n- item\n\n  ```mermaid\n  graph LR\n  ```\n')
    expect(diagrams(e)).toHaveLength(0)
  })

  it('several diagrams of different kinds in one note', async () => {
    const kinds = [FLOW, SEQUENCE, 'classDiagram\n    Animal <|-- Pato', 'stateDiagram-v2\n    [*] --> Ativo', 'erDiagram\n    CLIENTE ||--o{ PEDIDO : faz', 'gantt\n    title Plano\n    section A\n    Tarefa :a1, 2024-01-01, 3d']
    // `|` is the caret in mountVisual: the document's pipes are written as ¦.
    const text = `# Nota\n\n${kinds.map((k) => block(k.replace(/\|/g, '¦'))).join('\n\nTexto\n\n')}\n`
    const e = mount(`|${text}`)
    expect(diagramBlocks(e.view.state).map((b) => b.code)).toEqual(kinds)
    // Only what is on screen is drawn (jsdom's screen holds a few of them).
    const onScreen = diagrams(e).length
    expect(onScreen).toBeGreaterThan(1)
    await settle(e, () => expect(drawnCodes(e)).toEqual(kinds.slice(0, onScreen)))
    expect(e.text).toBe(text.replace(/¦/g, '|'))
  })
})

describe('editing', () => {
  const text = `Antes\n\n${block(FLOW)}\n\nDepois`
  const bodyFrom = text.indexOf('flowchart')
  const bodyTo = text.indexOf('\n```', bodyFrom)

  it('a click on the diagram shows its code, caret at its start, nothing changed', async () => {
    const e = mount(`|${text}`)
    await settle(e, () => expect(drawnCodes(e)).toEqual([FLOW]))
    click(diagrams(e)[0])
    expect(e.view.state.selection.main.head).toBe(bodyFrom)
    expect(e.text).toBe(text)
    expect(e.shown).toContain('flowchart TD')
    // The diagram stays visible below the code.
    expect(e.$('.md-diagram-preview')).toHaveLength(1)
    expect(drawnCodes(e)).toEqual([FLOW])
  })

  it('leaving the block draws it again', () => {
    const e = mount(`|${text}`)
    click(diagrams(e)[0])
    e.view.dispatch({ selection: { anchor: text.length } })
    expect(e.$('.md-diagram-preview')).toHaveLength(0)
    expect(diagrams(e)).toHaveLength(1)
    expect(e.shown).not.toContain('flowchart TD')
    expect(e.text).toBe(text)
  })

  it('the diagram under the code follows what is typed', async () => {
    const e = mount(`|${text}`)
    click(diagrams(e)[0])
    e.view.dispatch({ selection: { anchor: bodyTo } })
    // Enter keeps the indentation of the line above.
    e.type('\nD --> E[Novo]')
    expect(e.text).toBe(text.replace('D[Humor]', 'D[Humor]\n    D --> E[Novo]'))
    await settle(e, () => expect(drawnCodes(e)).toEqual([`${FLOW}\n    D --> E[Novo]`]))
    // Not once per key: what was typed in a row is drawn once it pauses.
    expect(rendered.filter((r) => r.code.startsWith(FLOW + '\n')).length).toBeLessThan(4)
  })

  it('a mistake keeps the last diagram that worked, and the code as typed', async () => {
    const e = mount(`|${text}`)
    await settle(e, () => expect(drawnCodes(e)).toEqual([FLOW]))
    click(diagrams(e)[0])
    e.view.dispatch({ selection: { anchor: bodyTo } })
    e.type(' ERRO')
    const wrong = text.replace('D[Humor]', 'D[Humor] ERRO')
    expect(e.text).toBe(wrong)
    const preview = () => e.$('.md-diagram-preview')[0]
    await settle(e, () => expect(preview().querySelector<HTMLElement>('.md-diagram-status')!.textContent).toBe('Parse error on line 2'))
    expect(drawnCodes(e)).toEqual([FLOW])
    expect(preview().querySelector<HTMLElement>('.md-diagram-status')!.dataset.kind).toBe('error')
    // Drawn again outside the block: still the last good diagram, with the error.
    e.view.dispatch({ selection: { anchor: 0 } })
    await settle(e, () => expect(diagrams(e)[0].querySelector('.md-diagram-status')!.textContent).toBe('Parse error on line 2'))
    expect(drawnCodes(e)).toEqual([FLOW])
    expect(e.text).toBe(wrong)
  })

  it('a diagram that never worked shows its error, not a drawing', async () => {
    const e = mount(`|x\n\n${block('flowchart TD\n  ERRO')}\n`)
    await settle(e, () => expect(diagrams(e)[0].querySelector('.md-diagram-status')!.textContent).toBe('Parse error on line 2'))
    expect(diagrams(e)[0].querySelector('svg')).toBeNull()
  })

  it('undo and redo bring the text and the drawing back', async () => {
    const e = mount(`|${text}`)
    click(diagrams(e)[0])
    e.view.dispatch({ selection: { anchor: bodyTo } })
    e.type('\n    D --> F')
    const typed = e.text
    e.view.dispatch({ selection: { anchor: 0 } })
    undo(e.view)
    expect(e.text).toBe(text)
    redo(e.view)
    expect(e.text).toBe(typed)
    undo(e.view)
    expect(e.text).toBe(text)
    e.view.dispatch({ selection: { anchor: 0 } })
    await settle(e, () => expect(drawnCodes(e)).toEqual([FLOW]))
  })

  it('a deleted diagram comes back with undo', () => {
    const e = mount(`|${text}`)
    const from = text.indexOf('```')
    e.view.dispatch({ selection: { anchor: from - 1, head: text.indexOf('Depois') - 1 } })
    e.key('Backspace')
    expect(diagrams(e)).toHaveLength(0)
    undo(e.view)
    expect(e.text).toBe(text)
    e.view.dispatch({ selection: { anchor: 0 } })
    expect(diagrams(e)).toHaveLength(1)
  })

  it('pasted diagrams are drawn, the text exactly as pasted', () => {
    const e = mount('Antes\n|')
    const pasted = `${block(SEQUENCE)}\n\n${block(FLOW)}\n`
    e.paste(pasted)
    expect(e.text).toBe(`Antes\n${pasted}`)
    e.view.dispatch({ selection: { anchor: 0 } })
    expect(diagrams(e)).toHaveLength(2)
  })
})

describe('caret and selection', () => {
  const text = `Antes\n${block(FLOW)}\nDepois`
  const from = text.indexOf('```')
  const to = text.indexOf('\nDepois')

  it('arrows into the block show its code', () => {
    const e = mount(`Antes|\n${block(FLOW)}\nDepois`)
    e.key('ArrowRight')
    expect(e.view.state.selection.main.head).toBeGreaterThanOrEqual(from)
    expect(e.view.state.selection.main.head).toBeLessThanOrEqual(to)
    expect(e.$('.md-diagram-preview')).toHaveLength(1)

    const after = mount(`Antes\n${block(FLOW)}\n|Depois`)
    after.key('ArrowLeft')
    expect(after.view.state.selection.main.head).toBeLessThanOrEqual(to)
    expect(after.$('.md-diagram-preview')).toHaveLength(1)
    expect(after.text).toBe(text)
  })

  it('Backspace and Delete elsewhere work as before', () => {
    const e = mount(`Ante|s\n${block(FLOW)}\nDepois`)
    e.key('Backspace')
    expect(e.text).toBe(text.replace('Antes', 'Ants'))
  })

  it('a selection across the whole diagram keeps it drawn and marked; copying gives the Markdown', () => {
    const e = mount(`A|ntes\n${block(FLOW)}\nDep|ois`)
    e.surface.focus()
    expect(e.$('.md-diagram-preview')).toHaveLength(0)
    expect(e.$('.md-diagram-selected')).toHaveLength(1)
    expect(e.copy()).toBe(text.slice(1, text.indexOf('ois')))
  })

  it('select all: every diagram stays drawn and selected, also the last one of the note', () => {
    const e = mount(`|${text}\n\n${block(SEQUENCE)}`)
    e.surface.selectAll()
    expect(e.$('.md-diagram-selected')).toHaveLength(2)
    expect(e.$('.md-diagram-preview')).toHaveLength(0)
  })

  it('a selection that ends inside the block shows its code', () => {
    const e = mount(`A|ntes\n${block('flowchart TD\n    A --> |B')}\nDepois`)
    expect(e.$('.md-diagram-preview')).toHaveLength(1)
  })

  it('the find bar shows the code where the match is', () => {
    const e = mount(`|${text}`)
    const at = text.indexOf('Dashboard')
    e.surface.revealRange(at, at + 'Dashboard'.length)
    expect(e.view.state.sliceDoc(e.view.state.selection.main.from, e.view.state.selection.main.to)).toBe('Dashboard')
    expect(e.shown.some((l) => l?.includes('Dashboard'))).toBe(true)
    expect(e.$('.md-match')).toHaveLength(1)
  })
})

describe('connection', () => {
  it('without the library offline: a message, the code untouched, and drawn once the connection is back', async () => {
    network.offline = true
    const text = `x\n\n${block(FLOW)}\n`
    const e = mount(`|${text}`)
    const status = () => diagrams(e)[0].querySelector<HTMLElement>('.md-diagram-status')!
    await settle(e, () => expect(status().textContent).toContain('sem internet'))
    expect(status().dataset.kind).toBe('offline')
    expect(drawnCodes(e)).toEqual([''])
    network.offline = false
    window.dispatchEvent(new Event('online'))
    await settle(e, () => expect(drawnCodes(e)).toEqual([FLOW]))
    expect(status().hidden).toBe(true)
    expect(e.text).toBe(text)
  })
})

describe('deleting a diagram', () => {
  const text = `Antes\n${block(FLOW)}\nDepois`
  const from = text.indexOf('```')
  const to = text.indexOf('\nDepois')
  const selection = (e: Editor) => [e.view.state.selection.main.anchor, e.view.state.selection.main.head]
  const isSelected = (e: Editor) => e.$('.md-diagram-selected').length === 1 && e.$('.md-diagram-preview').length === 0

  it('Backspace after it selects it, without touching the text; again, it is gone with its line', () => {
    const e = mount(`Antes\n${block(FLOW)}\n|Depois`)
    e.key('Backspace')
    expect(e.text).toBe(text)
    expect(selection(e)).toEqual([from, to])
    expect(isSelected(e)).toBe(true)
    e.key('Backspace')
    expect(e.text).toBe('Antes\nDepois')
    expect(e.marked).toBe('Antes\n|Depois')
  })

  it('Delete before it selects it; again, it is gone with its line', () => {
    const e = mount(`Antes|\n${block(FLOW)}\nDepois`)
    e.key('Delete')
    expect(e.text).toBe(text)
    expect(isSelected(e)).toBe(true)
    e.key('Delete')
    expect(e.text).toBe('Antes\nDepois')
  })

  it.each(['Backspace', 'Delete'])('a diagram selected with the mouse (the block exactly) goes with %s', (key) => {
    const e = mount(`|${text}`)
    e.view.dispatch({ selection: { anchor: from, head: to } })
    expect(isSelected(e)).toBe(true)
    e.key(key)
    expect(e.text).toBe('Antes\nDepois')
  })

  it('undo brings the whole block back, selected; redo removes it again', () => {
    const e = mount(`Antes\n${block(FLOW)}\n|Depois`)
    e.key('Backspace')
    e.key('Backspace')
    undo(e.view)
    expect(e.text).toBe(text)
    expect(isSelected(e)).toBe(true)
    redo(e.view)
    expect(e.text).toBe('Antes\nDepois')
    undo(e.view)
    expect(e.text).toBe(text)
  })

  it('no blank lines left over: one of the two around it goes too', () => {
    const e = mount(`Antes\n\n${block(FLOW)}\n\n|Depois`)
    e.key('Backspace')
    expect(e.text).toBe(`Antes\n\n${block(FLOW)}\nDepois`)
    e.key('Backspace')
    e.key('Backspace')
    expect(e.text).toBe('Antes\n\nDepois')
  })

  it('first and last in the note', () => {
    const first = mount(`${block(FLOW)}\n|Depois`)
    first.key('Backspace')
    first.key('Backspace')
    expect(first.text).toBe('Depois')
    const last = mount(`Antes|\n${block(FLOW)}`)
    last.key('Delete')
    last.key('Delete')
    expect(last.text).toBe('Antes')
    const alone = mount(`|${block(FLOW)}`)
    alone.view.dispatch({ selection: { anchor: 0, head: alone.text.length } })
    alone.key('Delete')
    expect(alone.text).toBe('')
  })

  it('select all with a diagram last, then Delete: the note is empty; undo brings everything back', () => {
    const doc = `Antes\n${block(FLOW)}`
    const e = mount(`|${doc}`)
    e.surface.selectAll()
    expect(isSelected(e)).toBe(true)
    e.key('Delete')
    expect(e.text).toBe('')
    undo(e.view)
    expect(e.text).toBe(doc)
  })

  it('a selection dragged across it, ending on its edge, keeps it drawn (no jump while dragging)', () => {
    const e = mount(`|${text}`)
    e.view.dispatch({ selection: { anchor: 2, head: from } })
    expect(diagrams(e).filter((d) => !d.classList.contains('md-diagram-preview'))).toHaveLength(1)
    expect(e.$('.md-diagram-preview')).toHaveLength(0)
    e.view.dispatch({ selection: { anchor: 2, head: to } })
    expect(isSelected(e)).toBe(true)
  })

  it('with it selected, the arrows leave it on their side, its code still hidden', () => {
    const e = mount(`|${text}`)
    e.view.dispatch({ selection: { anchor: from, head: to } })
    e.key('ArrowRight')
    expect(e.marked).toBe(`Antes\n${block(FLOW)}\n|Depois`)
    e.view.dispatch({ selection: { anchor: from, head: to } })
    e.key('ArrowLeft')
    expect(e.marked).toBe(`Antes|\n${block(FLOW)}\nDepois`)
    expect(e.$('.md-diagram-preview')).toHaveLength(0)
  })

  it('while its code is shown, Backspace deletes characters as in any code', () => {
    const e = mount(`|${text}`)
    click(diagrams(e)[0])
    e.view.dispatch({ selection: { anchor: text.indexOf('D[Humor]') + 'D[Humor]'.length } })
    e.key('Backspace')
    expect(e.text).toBe(text.replace('D[Humor]', 'D[Humor'))
  })

  it('text next to it is deleted as before', () => {
    const e = mount(`Antes\n${block(FLOW)}\nD|epois`)
    e.key('Backspace')
    expect(e.text).toBe(text.replace('Depois', 'epois'))
    const before = mount(`An|tes\n${block(FLOW)}\nDepois`)
    before.key('Delete')
    expect(before.text).toBe(text.replace('Antes', 'Anes'))
  })

  it('other code blocks keep their behaviour', () => {
    // Nothing of the diagrams acts here: the editor's own rules for code blocks apply, as before.
    const e = mount('Antes\n```js\nconst a = 1\n```\n|Depois')
    e.key('Backspace')
    expect(e.view.state.selection.main.empty).toBe(true)
    expect(diagramBlocks(e.view.state)).toHaveLength(0)
    const selectedCode = mount('|Antes\n```js\nconst a = 1\n```\nDepois')
    selectedCode.view.dispatch({ selection: { anchor: 6, head: 6 + '```js\nconst a = 1\n```'.length } })
    selectedCode.key('Backspace')
    // An ordinary selection: what was selected goes, the line stays.
    expect(selectedCode.text).toBe('Antes\n\nDepois')
  })
})

describe('theme', () => {
  it('drawn again in the dark theme when the app switches to it', async () => {
    const e = mount(`|x\n\n${block(FLOW)}\n`)
    await settle(e, () => expect(diagrams(e)[0].querySelector('svg')?.getAttribute('data-theme')).toBe('light'))
    document.documentElement.classList.add('dark')
    await settle(e, () => expect(diagrams(e)[0].querySelector('svg')?.getAttribute('data-theme')).toBe('dark'))
    expect(e.text).toBe(`x\n\n${block(FLOW)}\n`)
  })
})
