// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountVisual } from '@/test/visualEditor'
import { structureField } from './scan'
import { applyLink, insertCodeBlock, insertRule, insertTable, linkTarget, setHeading, toggleBlock, toggleMark } from './format'

type Editor = ReturnType<typeof mountVisual>
const open: Editor[] = []
const mount = (...args: Parameters<typeof mountVisual>) => {
  const editor = mountVisual(...args)
  open.push(editor)
  return editor
}
afterEach(() => {
  for (const e of open.splice(0)) e.destroy()
  document.body.replaceChildren()
})

describe('what is shown', () => {
  it.each([1, 2, 3, 4, 5, 6])('level %i titles, without the #', (level) => {
    const e = mount(`${'#'.repeat(level)} Minha anotação`)
    expect(e.shown).toEqual(['Minha anotação'])
    expect(e.lines()[0].classList).toContain(`md-h${level}`)
  })

  it.each([
    ['**a**', '.md-strong', 'a'],
    ['__a__', '.md-strong', 'a'],
    ['*a*', '.md-em', 'a'],
    ['_a_', '.md-em', 'a'],
    ['~~a~~', '.md-strike', 'a'],
    ['`a*b*`', '.md-code-inline', 'a*b*'],
    ['***a***', '.md-strong .md-em, .md-em .md-strong', 'a'],
    ['[texto](https://x.y)', '.md-link', 'texto'],
    ['<https://x.y>', '.md-link', 'https://x.y'],
    ['https://x.y', '.md-link', 'https://x.y'],
  ])('%s', (source, selector, text) => {
    const e = mount(`antes ${source} depois`)
    expect(e.shown).toEqual([`antes ${text} depois`])
    expect(e.$(selector).map((el) => el.textContent)).toEqual([text])
  })

  it('lists, with nesting and checklists', () => {
    const e = mount('- a\n  - b\n* c\n\n1. um\n2. dois\n\n- [ ] fazer\n- [x] feito')
    expect(e.shown).toEqual(['•a', '◦b', '•c', '', '1.um', '2.dois', '', 'fazer', 'feito'])
    expect(e.$('input[type=checkbox]').map((b) => (b as HTMLInputElement).checked)).toEqual([false, true])
    expect(e.lines()[1].getAttribute('style')).toMatch(/--md-depth: ?2/)
    expect(e.lines()[8].classList).toContain('md-done')
  })

  it('quotes, rules, code blocks, underlined titles and escapes', () => {
    const e = mount('> a\n> > b\n\n---\n\n```js\nlet x = 1\n```\n\nTítulo\n===\n\n\\*a\\*')
    expect(e.shown).toEqual(['a', 'b', '', '', '', 'js', 'let x = 1', '', 'Título', '', '*a*'])
    expect(e.$('.md-rule')).toHaveLength(1)
    expect(e.$('.md-h1').map((l) => l.textContent)).toEqual(['Título'])
    expect(e.$('.md-code').map((l) => l.textContent)).toEqual(['js', 'let x = 1'])
  })

  it('tables as cells, without pipes or the separator line', () => {
    const e = mount('¦ Nome ¦ Qtd ¦\n¦:---¦---:¦\n¦ **Pão** ¦ 2 \\¦ 3 ¦\n¦ ¦ x ¦')
    expect(e.lines().map((l) => [...l.querySelectorAll('.md-cell')].map((c) => c.textContent!.trim()))).toEqual([
      ['Nome', 'Qtd'],
      ['Pão', '2 | 3'],
      ['', 'x'],
    ])
    expect(e.shown.join('')).not.toContain('---')
  })

  it('single line breaks stay line breaks', () => {
    expect(mount('a\nb\n\nc').shown).toEqual(['a', 'b', '', 'c'])
  })

  it.each(['[ ] não é lista', '[nota] e [outra]', '#tag', '-5 graus', '2 * 3 * 4', 'a_b_c', '<b>x</b>', 'R$ 5 ~ 6'])('leaves %j as written', (source) => {
    expect(mount(source).shown).toEqual([source])
  })

  it('front matter is shown as it is', () => {
    expect(mount('---\ntags: x\n---\n\n# a').shown).toEqual(['---', 'tags: x', '---', '', 'a'])
  })
})

describe('never changes the source by itself', () => {
  const tricky =
    '* a\n+ b\n1. x\n1. y\n\n\n\n_i_ __b__  \nc\\\nd\n\n¦ a¦b ¦\n¦-¦:-:¦\n¦1¦\n\nT\n---\n\n~~~js\n\tx\n~~~\n\n[r][1] [^n] &amp; <div onclick="x">\n\n[1]: http://x "t"\n\n    código\n\n***\n- [X] z   \n  texto'
  it('opening, moving around and leaving', () => {
    const e = mount(tricky)
    const source = e.text
    expect(source).toBe(tricky.replace(/¦/g, '|'))
    for (let i = 0; i <= tricky.length; i++) e.view.dispatch({ selection: { anchor: i }, userEvent: 'select' })
    e.surface.focus()
    e.key('Escape')
    expect(e.text).toBe(source)
  })
  it('an edit touches only where it happens', () => {
    const e = mount(tricky)
    e.view.dispatch({ selection: { anchor: tricky.length } })
    e.type('!')
    expect(e.text).toBe(tricky.replace(/¦/g, '|') + '!')
  })
})

describe('typing', () => {
  it('turns Markdown into formatting as it is written', () => {
    const e = mount()
    e.type('# Compras\nhoje **muito** bom')
    expect(e.text).toBe('# Compras\nhoje **muito** bom')
    expect(e.shown).toEqual(['Compras', 'hoje muito bom'])
  })

  it('a whole phrase in bold stays bold after each space', () => {
    const e = mount('x **um|** y')
    e.type(' ')
    expect(e.$('.md-strong')[0].textContent).toBe('um ')
    expect(e.shown).toEqual(['x um  y'])
    e.type('dois')
    expect(e.marked).toBe('x **um dois|** y')
  })

  it('a space left at the end of bold text moves outside when the caret leaves', () => {
    const e = mount('**um|**fim')
    e.type(' ')
    e.view.dispatch({ selection: { anchor: e.text.length }, userEvent: 'select' })
    expect(e.text).toBe('**um** fim')
    const nested = mount('a ***um|***b')
    nested.type(' ')
    nested.view.dispatch({ selection: { anchor: 0 }, userEvent: 'select' })
    expect(nested.text).toBe('a ***um*** b')
  })

  it('in the middle of a paragraph and of a document', () => {
    const e = mount('# A\n\num **do|is** três\n\n- fim')
    e.type('X')
    expect(e.marked).toBe('# A\n\num **doX|is** três\n\n- fim')
  })

  it('replacing selected text keeps its formatting', () => {
    const e = mount('a **|dois|** b')
    e.type('três')
    expect(e.text).toBe('a **três** b')
  })

  it('``` closes itself and does not turn the rest into code', () => {
    const e = mount('|\n\n# depois')
    e.type('```js\nlet a')
    expect(e.text).toBe('```js\nlet a\n```\n\n# depois')
    expect(e.$('.md-h1')).toHaveLength(1)
  })
})

describe('lists', () => {
  it('Enter continues, an empty item ends the list', () => {
    const e = mount('- a|')
    e.type('\nb\n\nfim')
    expect(e.text).toBe('- a\n- b\n\nfim')
    expect(e.shown).toEqual(['•a', '•b', '', 'fim'])
  })
  it('Enter in a checklist creates an unchecked task', () => {
    const e = mount('- [x] a|')
    e.type('\nb')
    expect(e.text).toBe('- [x] a\n- [ ] b')
  })
  it('Enter in the middle of bold text splits it', () => {
    const e = mount('- **um |dois**')
    e.key('Enter')
    expect(e.marked).toBe('- **um**\n- **|dois**')
  })
  it('Enter right after bold text does not carry the marks along', () => {
    const e = mount('- **um|**')
    e.key('Enter')
    expect(e.marked).toBe('- **um**\n- |')
  })
  it('Backspace leaves the list, Tab and Shift+Tab change level', () => {
    const e = mount('- a\n- |b')
    e.key('Tab')
    expect(e.marked).toBe('- a\n  - |b')
    e.key('Tab', { shift: true })
    expect(e.marked).toBe('- a\n- |b')
    e.key('Backspace')
    expect(e.marked).toBe('- a\n\n|b')
  })
  it('clicking a checkbox changes one character, and undo brings it back', () => {
    const source = '* [ ] Estudar React\n* [ ] b'
    const e = mount(source)
    e.$('input')[0].click()
    expect(e.text).toBe('* [x] Estudar React\n* [ ] b')
    e.$('input')[0].click()
    expect(e.text).toBe(source)
    e.$('input')[1].click()
    e.surface.undo()
    expect(e.text).toBe(source)
  })
  it('Ctrl+Enter checks the task from the keyboard', () => {
    const e = mount('1. [ ] a|')
    e.key('Enter', { ctrl: true })
    expect(e.text).toBe('1. [x] a')
  })
})

describe('deleting around hidden marks', () => {
  it.each([
    ['**ab**|', '**a|**'],
    ['**ab|**', '**a|**'],
    ['x **|a**', 'x|**a**'],
    ['x **a|** y', 'x | y'],
    ['x **a**| y', 'x | y'],
    ['***a***|', '|'],
    ['[ab](http://x)|', '[a|](http://x)'],
    ['\\*|', '|'],
    ['# |a', '|a'],
    ['> |a', '|a'],
    ['a\n**|b**', 'a|**b**'],
    ['- a\n  |b', '- a|b'],
    ['a\n\n---\n|b', 'a\n\n|b'],
    ['Título\n===\n|b', 'Título|b'],
    ['👍🏽|', '|'],
    ['![x](http://y)|', '|'],
  ])('Backspace: %j → %j', (before, after) => {
    const e = mount(before)
    e.key('Backspace')
    expect(e.marked).toBe(after)
  })
  it.each([
    ['|**ab**', '|**b**'],
    ['a|\n- b', 'a|b'],
    ['a|\n# b', 'a|b'],
    ['a| **b** c', 'a|**b** c'],
  ])('Delete: %j → %j', (before, after) => {
    const e = mount(before)
    e.key('Delete')
    expect(e.marked).toBe(after)
  })
  it.each([
    ['a **b|c** d|', 'a **b|**'],
    ['|a **b|c**', '|**c**'],
    ['**a|b** c **d|e**', '**a|e**'],
    ['x **|abc|** y', 'x | y'],
    ['|# a\n- b|', '|'],
  ])('a selection: %j → %j', (before, after) => {
    const e = mount(before)
    const { main } = e.view.state.selection
    e.view.dispatch({ changes: { from: main.from, to: main.to }, userEvent: 'delete.selection' })
    expect(e.marked).toBe(after)
  })
})

describe('caret and selection', () => {
  it('never rests before hidden markup at the start of a line', () => {
    const e = mount('a\n## b\n- [ ] c')
    e.view.dispatch({ selection: { anchor: 2 }, userEvent: 'select.pointer' })
    expect(e.marked).toBe('a\n## |b\n- [ ] c')
    e.key('ArrowLeft')
    expect(e.marked).toBe('a|\n## b\n- [ ] c')
    e.view.dispatch({ selection: { anchor: 8 }, userEvent: 'select.pointer' })
    expect(e.marked).toBe('a\n## b\n- [ ] |c')
  })
  it('keeps the caret with its text when the document changes elsewhere', () => {
    const e = mount('um\ndois| três')
    e.surface.replaceText('zero\num\ndois três')
    expect(e.marked).toBe('zero\num\ndois| três')
    e.surface.undo() // someone else's change is not ours to undo
    expect(e.text).toBe('zero\num\ndois três')
  })
  it('keeps a selection through formatting', () => {
    const e = mount('a |bc| d')
    toggleMark('strong')(e.view)
    expect(e.marked).toBe('a **|bc|** d')
    toggleMark('strong')(e.view)
    expect(e.marked).toBe('a |bc| d')
  })
})

describe('undo and redo', () => {
  it('go back and forth exactly', () => {
    const e = mount('- **a|**')
    e.type(' b')
    e.key('Enter')
    e.type('c')
    const after = e.text
    while (e.text !== '- **a**') {
      const before = e.text
      e.key('z', { ctrl: true })
      if (e.text === before) break
    }
    expect(e.text).toBe('- **a**')
    for (let i = 0; i < 10; i++) e.key('y', { ctrl: true })
    expect(e.text).toBe(after)
  })
  it('opening another document starts over', () => {
    const e = mount('a|')
    e.type('b')
    e.surface.load('outro')
    e.surface.undo()
    expect(e.text).toBe('outro')
  })
})

describe('formatting commands and shortcuts', () => {
  it.each([
    ['b', {}, 'a **|bc|** d'],
    ['i', {}, 'a *|bc|* d'],
    ['x', { shift: true }, 'a ~~|bc|~~ d'],
    ['e', {}, 'a `|bc|` d'],
  ])('Ctrl+%s', (key, mods, expected) => {
    const e = mount('a |bc| d')
    e.key(key, { ctrl: true, ...mods })
    expect(e.marked).toBe(expected)
  })
  it.each([
    ['|a b|', '**|a b|**'],
    ['a| b |c', 'a **|b|** c'], // spaces stay outside
    ['**a |b| c**', '**a** |b| **c**'],
    ['a |b **c** d| e', 'a **|b c d|** e'],
    ['- |a\n- b|', '- **|a**\n- **b|**'],
    ['|a *b| c*', '**|a** ***b|** c*'],
  ])('bold on %j → %j', (before, after) => {
    const e = mount(before)
    toggleMark('strong')(e.view)
    expect(e.marked).toBe(after)
  })
  it('with nothing selected, applies to what is typed next', () => {
    const e = mount('a |')
    e.key('b', { ctrl: true })
    e.key('i', { ctrl: true })
    e.type('bc')
    expect(e.marked).toBe('a ***bc|***')
    e.key('b', { ctrl: true })
    e.key('i', { ctrl: true })
    e.type(' d')
    expect(e.text).toBe('a ***bc*** d')
  })
  it('titles and lists', () => {
    const e = mount('um|')
    setHeading(2)(e.view)
    expect(e.marked).toBe('## um|')
    setHeading(3)(e.view)
    expect(e.text).toBe('### um')
    toggleBlock('bullet')(e.view)
    expect(e.text).toBe('- um')
    toggleBlock('task')(e.view)
    expect(e.text).toBe('- [ ] um')
    toggleBlock('task')(e.view)
    expect(e.text).toBe('um')
    toggleBlock('quote')(e.view)
    expect(e.text).toBe('> um')
  })
  it('numbers the selected lines and keeps neighbouring text out of the list', () => {
    const e = mount('antes\n|a\nb|\ndepois')
    toggleBlock('ordered')(e.view)
    expect(e.text).toBe('antes\n\n1. a\n2. b\n\ndepois')
  })
  it('inserts blocks', () => {
    const code = mount('a|')
    insertCodeBlock(code.view)
    code.type('x')
    expect(code.text).toBe('a\n\n```\nx\n```\n')
    const rule = mount('a|')
    insertRule(rule.view)
    rule.type('b')
    expect(rule.text).toBe('a\n\n---\nb\n')
  })
})

describe('tables', () => {
  it('are filled in with Tab and Enter', () => {
    const e = mount('|')
    insertTable(e.view)
    e.type('Nome')
    e.key('Tab')
    e.type('Qtd')
    e.key('Tab')
    e.type('Pão')
    e.key('Tab')
    e.type('a¦b')
    e.key('Tab')
    e.type('Leite')
    expect(e.text.trim()).toBe('| Nome | Qtd |\n|---|---|\n| Pão | a\\|b |\n| Leite |  |')
    e.key('Enter')
    e.key('Enter') // an empty last row ends the table
    e.type('fim')
    expect(e.text.trimEnd()).toMatch(/\| Leite \| {2}\|\n\nfim$/)
    expect(e.lines().filter((l) => l.classList.contains('md-tr'))).toHaveLength(3)
  })
  it('Backspace and Delete at the edges of a cell do not break the table', () => {
    const source = '¦ a ¦ |b ¦\n¦---¦---¦\n¦ c ¦ d ¦'
    const e = mount(source)
    e.key('Backspace')
    expect(e.marked).toBe(source)
    e.key('Delete')
    e.key('Delete')
    expect(e.text).toBe('| a |  |\n|---|---|\n| c | d |')
    expect(e.$('.md-tr')).toHaveLength(2)
  })
  it('clicking an empty cell puts the caret in it, not in the next one', () => {
    const e = mount('¦ a ¦ b ¦ c ¦\n¦---¦---¦---¦\n¦ 1 ¦  ¦ 3 ¦')
    e.$('.md-empty-cell')[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    e.type('2')
    expect(e.text).toContain('| 1 | 2 | 3 |')
  })
  it('text pasted into a cell stays in it', () => {
    const e = mount('¦ a| ¦\n¦---¦')
    e.paste('1\n2¦3')
    expect(e.text).toBe('| a1 2\\|3 |\n|---|')
  })
  it('text typed right below does not become a row', () => {
    const e = mount('¦ a ¦\n¦---¦\n|')
    e.type('oi')
    expect(e.text).toBe('| a |\n|---|\n\noi')
  })
})

describe('copy and paste', () => {
  it('copies the Markdown source and pastes it back the same', () => {
    const e = mount('|# a\n- **b**|')
    e.surface.focus()
    expect(e.copy()).toBe('# a\n- **b**')
    const other = mount('|')
    other.paste('# a\n- **b**')
    expect(other.text).toBe('# a\n- **b**')
    expect(other.shown).toEqual(['a', '•b'])
  })
  it('only uses plain text', () => {
    const e = mount('x|')
    e.paste('<img src=x onerror=alert(1)>')
    expect(e.text).toBe('x<img src=x onerror=alert(1)>')
    expect(e.$('.md-image img, [onerror]')).toHaveLength(0)
  })
})

describe('links and safety', () => {
  it('creates, edits and removes links', () => {
    const e = mount('ver |aqui| já')
    applyLink(e.view, linkTarget(e.view.state), 'aqui', 'https://x.y/')
    expect(e.marked).toBe('ver [aqui](https://x.y/)| já')
    const target = linkTarget(e.view.state, 6)
    expect(target).toMatchObject({ existing: true, text: 'aqui', url: 'https://x.y/' })
    applyLink(e.view, target, 'a [b]', 'https://z.w/(1)')
    expect(e.text).toBe('ver [a \\[b\\]](<https://z.w/(1)>) já')
    applyLink(e.view, linkTarget(e.view.state, 6), 'aqui', null)
    expect(e.text).toBe('ver aqui já')
  })

  it('Ctrl+click opens only safe addresses; documents never create executable elements', () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(null)
    const e = mount(
      '[a](https://ok.com) [b](javascript:alert(1)) [c](data:text/html,x)\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n![x](javascript:alert(1)) ![y](http://inseguro/a.png) ![z](data:image/svg+xml;base64,AAAA)\n\n![ok](https://ok.com/a.png)',
    )
    for (let pos = 0; pos < 70; pos += 5) {
      vi.spyOn(e.view, 'posAtCoords').mockReturnValue(pos)
      e.view.contentDOM.dispatchEvent(new MouseEvent('mousedown', { ctrlKey: true, bubbles: true, cancelable: true }))
    }
    expect(openWindow).toHaveBeenCalled()
    for (const call of openWindow.mock.calls) expect(call).toEqual(['https://ok.com/', '_blank', 'noopener,noreferrer'])
    expect(e.$('script, iframe, a, [onerror], [onclick]')).toHaveLength(0)
    expect(e.$('.md-image img').map((i) => i.getAttribute('src'))).toEqual(['https://ok.com/a.png'])
    openWindow.mockRestore()
  })
})

describe('dragging text', () => {
  it.each([
    ['um **dois** tres', 5, 9, 16, 'um  tresdois'],
    ['um **dois** tres', 5, 7, 16, 'um **is** tresdo'],
    ['um dois tres', 3, 7, 0, 'doisum  tres'],
  ])('in %j leaves no mark behind, and undo brings it back', (source, from, to, at, expected) => {
    const e = mount(source)
    const insert = e.view.state.sliceDoc(from, to)
    e.view.dispatch({ changes: [{ from, to }, { from: at, insert }], selection: { anchor: at, head: at }, userEvent: 'move.drop' })
    expect(e.text).toBe(expected)
    const { main } = e.view.state.selection
    expect(e.view.state.sliceDoc(main.from, main.to)).toBe(insert)
    e.surface.undo()
    expect(e.text).toBe(source)
  })
})

describe('markup split over lines', () => {
  it.each(['[a](\nb)', '[a](b\n"t")', '[a\nb](c)', '![a](\nb)', '![a\nb](c)', '![a](b "t\nu")', '> [a](b\n> "t")', '- ![x\n  y](z)', '`a\nb`', '**a\nb**'])('%j opens, and is never changed', (source) => {
    const e = mount(source)
    expect(e.text).toBe(source)
    e.key('Backspace')
    e.surface.undo()
    expect(e.text).toBe(source)
  })
})

describe('documents too large to be parsed within one key press', () => {
  const block = '## Seção\n\ntexto com **negrito** e\n\n¦ a ¦ b ¦\n¦---¦---¦\n¦ 1 ¦ 2 ¦\n\n```js\nx\n```\n\n'
  /** The parser's clock always says that its time is over, as in a slow phone. */
  const slow = () => {
    let now = 0
    return vi.spyOn(Date, 'now').mockImplementation(() => (now += 30))
  }
  afterEach(() => vi.restoreAllMocks())

  it('deletes formatted text at the end without leaving marks behind', () => {
    const e = mount(`${block.repeat(400)}fim **forte**|`)
    slow()
    e.type('ab')
    for (let i = 0; i < 7; i++) e.key('Backspace')
    expect(e.text.slice(-9)).toBe('```\n\nfim ')
  })

  it('keeps formatting what is being typed', () => {
    const e = mount(`${block.repeat(400)}## Título|`)
    slow()
    e.type('s')
    expect(e.shown.at(-1)).toBe('Títulos')
    expect(e.shown.join('\n')).not.toContain('---')
  })

  it('finds the same hidden lines incrementally as from scratch', () => {
    const e = mount(`${block.repeat(30)}|${block.repeat(30)}`)
    for (const typed of ['```\n', 'a', '\n', '¦ x ¦\n', '> ', 'oi\n']) {
      e.type(typed)
      const fresh = mount(e.text.replace(/\|/g, '¦'))
      expect(e.view.state.field(structureField).hidden).toEqual(fresh.view.state.field(structureField).hidden)
      fresh.destroy()
    }
  })
})
