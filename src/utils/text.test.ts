import { describe, expect, it } from 'vitest'
import { caretPosition, findOccurrence } from './text'

describe('caretPosition', () => {
  it('is 1-based like Notepad', () => {
    expect(caretPosition('', 0)).toEqual({ line: 1, column: 1 })
    expect(caretPosition('abc\nde', 5)).toEqual({ line: 2, column: 2 })
    expect(caretPosition('abc\n', 4)).toEqual({ line: 2, column: 1 })
  })
})

describe('findOccurrence', () => {
  const text = 'Ola ola OLA'
  it('finds forward and wraps around', () => {
    expect(findOccurrence(text, 'ola', 0, 'next', false)).toBe(0)
    expect(findOccurrence(text, 'ola', 1, 'next', false)).toBe(4)
    expect(findOccurrence(text, 'ola', 9, 'next', false)).toBe(0)
  })
  it('finds backwards and wraps around', () => {
    expect(findOccurrence(text, 'ola', 4, 'previous', false)).toBe(0)
    expect(findOccurrence(text, 'ola', 0, 'previous', false)).toBe(8)
  })
  it('respects case when asked', () => {
    expect(findOccurrence(text, 'OLA', 0, 'next', true)).toBe(8)
    expect(findOccurrence(text, 'xyz', 0, 'next', true)).toBe(-1)
  })
})
