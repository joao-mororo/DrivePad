import { describe, expect, it } from 'vitest'
import { keepsAllText } from './textLoss'

describe('keepsAllText', () => {
  it.each([
    ['equal', 'a\nb', 'a\nb'],
    ['from nothing', '', 'qualquer'],
    ['added at the end of a line', 'pão', 'pão e leite'],
    ['added at the start', 'pão', 'comprar pão'],
    ['added in the middle', 'pão leite', 'pão, ovos, leite'],
    ['lines added in several places', 'a\nb\nc', '0\na\n1\nb\n2\nc\n3'],
  ])('nothing is lost: %s', (_, before, after) => expect(keepsAllText(before, after)).toBe(true))

  it.each([
    ['a word changed', 'pão branco', 'pão preto, fresco'],
    ['a line removed', 'a\nb\nc', 'a\nc\nd\ne'],
    ['lines swapped', 'a\nb', 'b\na\nc'],
    ['a repeated line removed', 'a\na', 'a\nb\nc'],
    ['a checkbox marked', '- [ ] pão', '- [x] pão, leite'],
    ['line endings changed', 'a\r\nb', 'a\nb\nc\nd'],
    ['everything erased', 'a', ''],
    ['letters only scattered', 'ab', 'xaxbx'],
  ])('something is lost: %s', (_, before, after) => expect(keepsAllText(before, after)).toBe(false))
})
