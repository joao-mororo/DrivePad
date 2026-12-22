// @vitest-environment jsdom
import { redo, undo } from '@codemirror/commands'
import type { Command } from '@codemirror/view'
import { GFM, parser as commonMark } from '@lezer/markdown'
import { afterEach, describe, expect, it } from 'vitest'
import { mountVisual } from '@/test/visualEditor'
import { cellStarts } from './scan'
import { addColumn, addRow, deleteColumn, deleteRow, tableState } from './tables'

type Editor = ReturnType<typeof mountVisual>
const open: Editor[] = []
const mount = (marked: string) => {
  const editor = mountVisual(marked)
  open.push(editor)
  return editor
}
afterEach(() => {
  for (const e of open.splice(0)) e.destroy()
  document.body.replaceChildren()
})

const gfm = commonMark.configure(GFM)
/** The tables of a document as GitHub Markdown reads them: the text of each cell, row by row. */
function tables(text: string): string[][][] {
  const found: string[][][] = []
  gfm.parse(text).iterate({
    enter(node) {
      if (node.name !== 'Table') return true
      const rows: string[][] = []
      for (let child = node.node.firstChild; child; child = child.nextSibling) {
        if (!['TableHeader', 'TableDelimiter', 'TableRow'].includes(child.name)) continue
        const end = text.indexOf('\n', child.from)
        const line = text.slice(child.from, end === -1 ? text.length : end)
        const { starts, count } = cellStarts(line)
        rows.push(Array.from({ length: count }, (_, i) => line.slice(starts[i] + 1, i + 1 < starts.length ? starts[i + 1] : line.length).trim()))
      }
      found.push(rows)
      return false
    },
  })
  return found
}
const only = (text: string) => {
  const found = tables(text)
  expect(found).toHaveLength(1)
  return found[0]
}

/**
 * Runs a command the way the menu does and checks what every operation must keep: the result is still one table
 * read as expected, one undo gives back exactly the original text and caret, and redo the result again.
 */
function apply(marked: string, command: Command) {
  const e = mount(marked)
  const before = { text: e.text, marked: e.marked }
  expect(command(e.view)).toBe(true)
  const after = { text: e.text, marked: e.marked }
  expect(undo(e.view)).toBe(true)
  expect(e.text).toBe(before.text)
  expect(e.marked).toBe(before.marked)
  expect(redo(e.view)).toBe(true)
  expect(e.text).toBe(after.text)
  expect(undo(e.view) && e.text).toBe(before.text) // the operation is one step, whatever came before
  redo(e.view)
  return { e, before: only(before.text), after: only(after.text), marked: after.marked }
}
const refused = (marked: string, command: Command) => {
  const e = mount(marked)
  const text = e.text
  expect(command(e.view)).toBe(false)
  expect(e.text).toBe(text)
}

const TABLE = '¦ Nome ¦ Qtd ¦\n¦:---¦---:¦\n¦ **Pão** ¦ 2 ¦\n¦ [site](https://x.y) ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦'

describe('columns', () => {
  it('to the right: an empty cell in every row and `---` under the header; the caret in the new cell', () => {
    const r = apply(TABLE.replace('Nome', 'No|me'), addColumn('right'))
    expect(r.marked).toBe(
      '¦ Nome ¦ | ¦ Qtd ¦\n¦:---¦---¦---:¦\n¦ **Pão** ¦  ¦ 2 ¦\n¦ [site](https://x.y) ¦  ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦',
    )
    expect(r.after).toEqual(r.before.map((row, i) => (i === 1 ? [':---', '---', '---:'] : [row[0], '', row[1]])))
  })

  it('to the left of the first: the alignments stay with their columns', () => {
    const r = apply(TABLE.replace('Nome', 'No|me'), addColumn('left'))
    expect(r.marked).toBe('¦ | ¦ Nome ¦ Qtd ¦\n¦---¦:---¦---:¦\n¦  ¦ **Pão** ¦ 2 ¦\n¦  ¦ [site](https://x.y) ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦')
  })

  it('to the right of the last, from a row: the caret in that row', () => {
    const r = apply(TABLE.replace('2', '2|'), addColumn('right'))
    expect(r.marked).toBe('¦ Nome ¦ Qtd ¦  ¦\n¦:---¦---:¦---¦\n¦ **Pão** ¦ 2 ¦ | ¦\n¦ [site](https://x.y) ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦  ¦')
  })

  it('deleted: its cell goes from every row, with its alignment; the caret in the cell that took its place', () => {
    const r = apply(TABLE.replace('Nome', 'No|me'), deleteColumn)
    expect(r.marked).toBe('¦ Qtd| ¦\n¦---:¦\n¦ 2 ¦\n¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦')
    const last = apply(TABLE.replace('Qtd', 'Q|td'), deleteColumn)
    expect(last.marked).toBe('¦ Nome| ¦\n¦:---¦\n¦ **Pão** ¦\n¦ [site](https://x.y) ¦')
  })

  it('the last column is never deleted', () => {
    refused('¦ a| ¦\n¦---¦\n¦ 1 ¦', deleteColumn)
  })

  it('escaped pipes are text, an escaped backslash before a pipe is not, and code is left as the parser reads it', () => {
    const source = '¦ a ¦ b ¦ c ¦\n¦---¦---¦---¦\n¦ x \\¦ y ¦ z\\\\¦ `k\\¦l` ¦'
    const added = apply(source.replace('b', 'b|'), addColumn('right'))
    expect(added.e.text).toBe('| a | b |  | c |\n|---|---|---|---|\n| x \\| y | z\\\\|  | `k\\|l` |')
    expect(added.after[2]).toEqual(['x \\| y', 'z\\\\', '', '`k\\|l`'])
    const deleted = apply(source.replace('a', 'a|'), deleteColumn)
    expect(deleted.e.text).toBe('| b | c |\n|---|---|\n| z\\\\| `k\\|l` |')
  })

  it('rows shorter or longer than the header: cells stay in their columns, missing ones are not made up', () => {
    const source = '¦ a ¦ b ¦ c ¦\n¦---¦---¦---¦\n¦ 1 ¦\n¦ 1 ¦ 2 ¦ 3 ¦ 4 ¦'
    const r = apply(source.replace('b', 'b|'), addColumn('right'))
    expect(r.e.text).toBe('| a | b |  | c |\n|---|---|---|---|\n| 1 |\n| 1 | 2 |  | 3 | 4 |')
    const d = apply(source.replace('c', 'c|'), deleteColumn)
    expect(d.e.text).toBe('| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 4 |')
  })

  it('a table without pipes at the edges stays a table', () => {
    const source = 'Nome ¦ Qtd\n--- ¦ ---\nPão ¦ 2'
    expect(apply(source.replace('Qtd', 'Qtd|'), addColumn('right')).e.text).toBe('Nome | Qtd|  |\n--- | ---| --- |\nPão | 2|  |')
    expect(apply(source.replace('Nome', '|Nome'), addColumn('left')).e.text).toBe('|  |Nome | Qtd\n| --- |--- | ---\n|  |Pão | 2')
    expect(apply(source.replace('Nome', '|Nome'), deleteColumn).e.text).toBe(' Qtd |\n --- |\n 2 |')
    expect(apply('a ¦ b ¦ c\n-¦-¦-\n1| ¦ 2 ¦ 3', deleteColumn).e.text).toBe(' b | c\n-|-\n 2 | 3')
    expect(apply('¦ a ¦ b\n¦-¦-\n¦ 1| ¦ 2', deleteColumn).e.text).toBe('| b |\n|- |\n| 2 |')
    expect(apply(source.replace('Qtd', '|Qtd'), deleteColumn).e.text).toBe('Nome |\n--- |\nPão |')
  })
})

describe('rows', () => {
  it('below: empty cells for every column, the caret in the same column', () => {
    const r = apply(TABLE.replace('2', '|2'), addRow('below'))
    expect(r.marked).toBe('¦ Nome ¦ Qtd ¦\n¦:---¦---:¦\n¦ **Pão** ¦ 2 ¦\n¦  ¦ | ¦\n¦ [site](https://x.y) ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦')
    expect(r.after).toEqual([...r.before.slice(0, 3), ['', ''], r.before[3]])
  })

  it('above', () => {
    const r = apply(TABLE.replace('Pão', '|Pão'), addRow('above'))
    expect(r.marked).toBe('¦ Nome ¦ Qtd ¦\n¦:---¦---:¦\n¦ | ¦  ¦\n¦ **Pão** ¦ 2 ¦\n¦ [site](https://x.y) ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦')
  })

  it('below the header goes below the `|---|` line; above it, nothing', () => {
    expect(apply(TABLE.replace('Qtd', '|Qtd'), addRow('below')).marked).toBe(
      '¦ Nome ¦ Qtd ¦\n¦:---¦---:¦\n¦  ¦ | ¦\n¦ **Pão** ¦ 2 ¦\n¦ [site](https://x.y) ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦',
    )
    refused(TABLE.replace('Qtd', '|Qtd'), addRow('above'))
  })

  it('deleted: only that line; the caret goes to the row that took its place, or the one above', () => {
    const r = apply(TABLE.replace('Pão', '|Pão'), deleteRow)
    expect(r.marked).toBe('¦ Nome ¦ Qtd ¦\n¦:---¦---:¦\n¦ [site](https://x.y)| ¦ ![foto](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c) ¦')
    expect(r.after).toEqual([...r.before.slice(0, 2), r.before[3]])
    const last = apply(TABLE.replace('site', '|site'), deleteRow)
    expect(last.marked).toBe('¦ Nome ¦ Qtd ¦\n¦:---¦---:¦\n¦ **Pão**| ¦ 2 ¦')
  })

  it('the header is never deleted; a table can be left with the header only', () => {
    refused(TABLE.replace('Nome', '|Nome'), deleteRow)
    const r = apply('¦ a ¦ b ¦\n¦---¦---¦\n¦ 1 ¦ |2 ¦\n\nfim', deleteRow)
    expect(r.marked).toBe('¦ a ¦ b| ¦\n¦---¦---¦\n\nfim')
  })

  it('a table with the header only gets its first row', () => {
    expect(apply('¦ a| ¦ b ¦\n¦---¦---¦', addRow('below')).marked).toBe('¦ a ¦ b ¦\n¦---¦---¦\n¦ | ¦  ¦')
  })

  it('in a quote and in a list, new rows keep the marks and indentation', () => {
    expect(apply('> ¦ a ¦ b ¦\n> ¦---¦---¦\n> ¦ 1| ¦ 2 ¦', addRow('below')).e.text).toBe('> | a | b |\n> |---|---|\n> | 1 | 2 |\n> |  |  |')
    expect(apply('> ¦ a ¦ b ¦\n> ¦---¦---¦\n> ¦ 1| ¦ 2 ¦', addColumn('right')).e.text).toBe('> | a |  | b |\n> |---|---|---|\n> | 1 |  | 2 |')
    expect(apply('- item\n\n  ¦ a ¦ b ¦\n  ¦---¦---¦\n  ¦ 1| ¦ 2 ¦', addRow('above')).e.text).toBe('- item\n\n  | a | b |\n  |---|---|\n  |  |  |\n  | 1 | 2 |')
    expect(apply('- item\n\n  ¦ a ¦ b ¦\n  ¦---¦---¦\n  ¦ 1| ¦ 2 ¦', deleteColumn).e.text).toBe('- item\n\n  | b |\n  |---|\n  | 2 |')
  })

  it('the text around the table is never touched', () => {
    const r = apply('antes\n\n¦ a ¦ b ¦\n¦---¦---¦\n¦ 1| ¦ 2 ¦\n\ndepois **x** ¦ y', addColumn('left'))
    expect(r.e.text).toBe('antes\n\n|  | a | b |\n|---|---|---|\n|  | 1 | 2 |\n\ndepois **x** | y')
  })
})

describe('outside a table, or read-only', () => {
  it.each([
    ['text', 'um |dois'],
    ['a pipe in text', 'a ¦ b|'],
  ])('%s: nothing happens', (_, marked) => {
    for (const command of [addColumn('left'), addColumn('right'), deleteColumn, addRow('above'), addRow('below'), deleteRow]) refused(marked, command)
  })
})

describe('what the toolbar is told', () => {
  it('follows the caret: in which table, on the header or not, how many columns', () => {
    const e = mount('fora|\n\n¦ a ¦ b ¦ c ¦\n¦---¦---¦---¦\n¦ 1 ¦ 2 ¦ 3 ¦\n\n¦ x ¦\n¦---¦')
    expect(tableState(e.view.state)).toBeNull()
    const at = (text: string) => e.view.dispatch({ selection: { anchor: e.text.indexOf(text) } })
    at('b')
    expect(tableState(e.view.state)).toEqual({ header: true, columns: 3 })
    at('2')
    expect(tableState(e.view.state)).toEqual({ header: false, columns: 3 })
    addColumn('right')(e.view)
    expect(tableState(e.view.state)).toEqual({ header: false, columns: 4 })
    at('x')
    expect(tableState(e.view.state)).toEqual({ header: true, columns: 1 })
  })
})

describe('with the keyboard', () => {
  it('Tab goes through a new column, and a row added at the end with Tab has every column', () => {
    const e = mount('¦ a| ¦ b ¦\n¦---¦---¦\n¦ 1 ¦ 2 ¦')
    addColumn('right')(e.view)
    e.type('nova')
    e.key('Tab')
    e.type('!')
    e.key('Tab', { shift: true })
    e.key('Tab', { shift: true })
    e.type('?')
    expect(e.text).toBe('| a? | nova | b! |\n|---|---|---|\n| 1 |  | 2 |')
    for (let i = 0; i < 6; i++) e.key('Tab')
    e.type('fim')
    expect(e.text).toBe('| a? | nova | b! |\n|---|---|---|\n| 1 |  | 2 |\n| fim |  |  |')
    expect(only(e.text)).toHaveLength(4)
  })

  it('typing goes on in the cell where the caret was left', () => {
    const e = mount('¦ a ¦ b ¦\n¦---¦---¦\n¦ 1| ¦ 2 ¦')
    addRow('below')(e.view)
    e.type('x')
    deleteColumn(e.view)
    e.type('y')
    expect(e.text).toBe('| b |\n|---|\n| 2 |\n| y |')
  })
})

describe('a large table', () => {
  it('600 rows: every operation keeps every other cell, and is one undo', () => {
    const rows = Array.from({ length: 600 }, (_, i) => `¦ ${i} ¦ **${i}** ¦ a\\¦b ¦`).join('\n')
    const source = `¦ n ¦ b ¦ c ¦\n¦---¦:-:¦--:¦\n${rows}`
    const added = apply(source.replace('¦ b ¦', '¦ b| ¦'), addColumn('left'))
    expect(added.after).toEqual(added.before.map((row, i) => (i === 1 ? ['---', '---', ':-:', '--:'] : [row[0], '', row[1], row[2]])))
    const deleted = apply(source.replace('¦ 300 ¦', '¦ 300| ¦'), deleteColumn)
    expect(deleted.after).toEqual(deleted.before.map((row) => row.slice(1)))
    const below = apply(source.replace('¦ 599 ¦', '¦ 599| ¦'), addRow('below'))
    expect(below.after).toEqual([...below.before, ['', '', '']])
  })
})
