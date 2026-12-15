import { describe, expect, it } from 'vitest'
import { backspace, enter, shiftItems, type TextEdit } from './listEditing'

/** `|` marks the caret (or both ends of the selection). */
function run(marked: string, fn: (text: string, start: number, end: number) => TextEdit | null): string | null {
  const start = marked.indexOf('|')
  const text = marked.replace(/\|/g, '')
  const second = marked.indexOf('|', start + 1)
  const end = second === -1 ? start : second - 1
  const edit = fn(text, start, end)
  if (!edit) return null
  const after = text.slice(0, edit.from) + edit.insert + text.slice(edit.to)
  const { start: s, end: e } = edit.selection
  return s === e ? `${after.slice(0, s)}|${after.slice(s)}` : `${after.slice(0, s)}|${after.slice(s, e)}|${after.slice(e)}`
}
const onEnter = (t: string) => run(t, (text, pos) => enter(text, pos))
const onEnterVisual = (t: string) => run(t, (text, pos) => enter(text, pos, { separate: true }))
const onBackspace = (t: string) => run(t, (text, pos) => backspace(text, pos))
const onTab = (t: string) => run(t, (text, s, e) => shiftItems(text, s, e, 'in'))
const onShiftTab = (t: string) => run(t, (text, s, e) => shiftItems(text, s, e, 'out'))

describe('Enter', () => {
  it.each([
    ['- a|', '- a\n- |'],
    ['* a|', '* a\n* |'],
    ['+ a|', '+ a\n+ |'],
    ['- a|b', '- a\n- |b'],
    ['- |a', '- \n- |a'],
    ['  - a|', '  - a\n  - |'],
    ['- [x] a|', '- [x] a\n- [ ] |'],
    ['- [ ] a|\n- [ ] b', '- [ ] a\n- [ ] |\n- [ ] b'],
    ['1. a|', '1. a\n2. |'],
    ['9) a|', '9) a\n10) |'],
    ['1. a|\n2. b\n3. c', '1. a\n2. |\n3. b\n4. c'],
    ['1. a|\n   - x\n2. b', '1. a\n2. |\n   - x\n3. b'],
    ['1. a|\n1. b', '1. a\n1. |\n1. b'], // "1. 1. 1." numbering is respected
    ['1. a|\n5. b', '1. a\n2. |\n5. b'],
    ['> - a|', '> - a\n> - |'],
    ['> a|', '> a\n> |'],
  ])('%j → %j', (before, after) => expect(onEnter(before)).toBe(after))

  it.each([
    ['- a\n- |', '- a\n|'],
    ['- a\n- [ ] |', '- a\n|'],
    ['1. a\n2. |', '1. a\n|'],
    ['- a\n  - |', '- a\n- |'], // a nested list ends one level at a time
    ['1. a\n   - |\n2. b', '1. a\n2. |\n3. b'],
    ['> a\n> |', '> a\n|'],
  ])('on an empty item leaves the list: %j → %j', (before, after) => expect(onEnter(before)).toBe(after))

  it('visual mode keeps the blank line that really ends the list', () => {
    expect(onEnterVisual('- a\n- |')).toBe('- a\n\n|')
    expect(onEnterVisual('> a\n> |')).toBe('> a\n\n|')
  })

  it.each(['texto|', '|- a', '-a|', '**a**|', '---|', '- - -|', '```\n- a|\n```', '2024 foi|', ''])('does nothing special in %j', (t) => {
    expect(onEnter(t.includes('|') ? t : '|')).toBeNull()
  })
})

describe('Backspace at the start of an item', () => {
  it.each([
    ['- |a', '|a'],
    ['- [x] |a', '|a'],
    ['3. |a', '|a'],
    ['- a\n  - |b', '- a\n- |b'],
    ['1. a\n   1. |b\n2. c', '1. a\n2. |b\n3. c'],
    ['> - |a', '> |a'],
  ])('%j → %j', (before, after) => expect(onBackspace(before)).toBe(after))

  it.each(['- a|', '-| a', 'a|', '|- a'])('is a normal Backspace in %j', (t) => expect(onBackspace(t)).toBeNull())
})

describe('Tab and Shift+Tab', () => {
  it.each([
    ['- a\n- b|', '- a\n  - b|'],
    ['1. a\n2. b|\n3. c', '1. a\n   1. b|\n2. c'],
    ['- a\n  - x\n- b|', '- a\n  - x\n  - b|'],
    ['- a\n- b|\n  - c\n    texto', '- a\n  - b|\n    - c\n      texto'],
    ['- a\n- |b\n- c|', '- a\n  - |b\n  - c|'],
    ['- [ ] a\n- [x] b|', '- [ ] a\n  - [x] b|'],
  ])('Tab: %j → %j', (before, after) => expect(onTab(before)).toBe(after))

  it.each([
    ['- a\n  - b|', '- a\n- b|'],
    ['1. a\n   - b|\n2. c', '1. a\n2. b|\n3. c'],
    ['- a\n  - b|\n    - c', '- a\n- b|\n  - c'],
    ['- a\n\t- b|', '- a\n- b|'],
  ])('Shift+Tab: %j → %j', (before, after) => expect(onShiftTab(before)).toBe(after))

  it('the first item and the first level stay where they are', () => {
    expect(onTab('- a|')).toBe('- a|')
    expect(onShiftTab('- a|')).toBe('- a|')
  })
  it('outside a list Tab keeps its current meaning', () => {
    expect(onTab('texto|')).toBeNull()
    expect(onTab('```\n- a|\n```')).toBeNull()
  })
  it('Tab then Shift+Tab gives the same text back', () => {
    const text = '1. a\n2. b|\n   - x\n3. c'
    expect(onShiftTab(onTab(text)!)).toBe(text)
  })
})
