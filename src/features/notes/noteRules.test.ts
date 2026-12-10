import { describe, expect, it } from 'vitest'
import { sanitizeTitle, uniqueTitle, validateTitle } from './noteRules'

describe('sanitizeTitle', () => {
  it.each([
    ['  Notas  ', 'Notas'],
    ['a/b\\c:d*e?f"g<h>i|j', 'a b c d e f g h i j'],
    ['relatório.txt', 'relatório'],
    ['RELATÓRIO.TXT', 'RELATÓRIO'],
    ['fim...', 'fim'],
    ['linha\nnova', 'linha nova'],
  ])('%j → %j', (input, expected) => expect(sanitizeTitle(input)).toBe(expected))

  it('caps the length', () => expect(sanitizeTitle('x'.repeat(500))).toHaveLength(120))
})

describe('validateTitle', () => {
  it('rejects reserved Windows names', () => {
    expect(validateTitle('CON', [])).toMatchObject({ ok: false })
  })
  it('compares case-insensitively but allows the current title', () => {
    expect(validateTitle('ideias', ['Ideias'])).toMatchObject({ ok: false })
    expect(validateTitle('ideias', ['Ideias'], 'Ideias')).toEqual({ ok: true, title: 'ideias' })
  })
})

describe('uniqueTitle', () => {
  it('appends the first free number', () => {
    expect(uniqueTitle('Sem título', ['Sem título', 'sem título 2'])).toBe('Sem título 3')
  })
  it('falls back to the default title for empty input', () => {
    expect(uniqueTitle('???', [])).toBe('Sem título')
  })
})
