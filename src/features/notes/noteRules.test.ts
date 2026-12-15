import { describe, expect, it } from 'vitest'
import { formatOf, identifyFile, sanitizeTitle, toFileName, uniqueTitle, validateTitle } from './noteRules'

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

describe('file names and formats', () => {
  const name = (title: string, remoteName: string | null, format?: 'text' | 'markdown') => toFileName({ title, remoteName, format })

  it('new notes get the extension of their format, never doubled', () => {
    expect(name('Compras', null, 'markdown')).toBe('Compras.md')
    expect(name('Compras', null, 'text')).toBe('Compras.txt')
    for (const typed of ['Compras.md', 'Compras.MD', 'Compras.markdown', 'Compras']) {
      expect(name(sanitizeTitle(typed, 'markdown'), null, 'markdown')).toBe('Compras.md')
    }
  })

  it('a note without a stored format is the plain text it always was', () => {
    expect(formatOf({})).toBe('text')
    expect(name('Antiga', null)).toBe('Antiga.txt')
  })

  it.each([
    ['Antiga.txt', undefined, 'Nova.txt'],
    ['Antiga.TXT', undefined, 'Nova.TXT'],
    ['Antiga', undefined, 'Nova'], // no extension stays without one
    ['v1.2', undefined, 'Nova'],
    ['Antiga.md', 'markdown', 'Nova.md'],
    ['Antiga.markdown', 'markdown', 'Nova.markdown'],
    ['Antiga', 'markdown', 'Nova'],
    ['Antiga.md.txt', 'markdown', 'Nova.md'], // renamed by an older app version
  ] as const)('renaming keeps the extension of %s', (remoteName, format, expected) => {
    expect(name('Nova', remoteName, format)).toBe(expected)
  })

  it.each([
    [{ name: 'a.md' }, undefined, 'a', 'markdown'],
    [{ name: 'a.MARKDOWN' }, undefined, 'a', 'markdown'],
    [{ name: 'a.txt' }, undefined, 'a', 'text'],
    [{ name: 'a', mimeType: 'text/plain' }, undefined, 'a', 'text'],
    [{ name: 'a', mimeType: 'text/markdown' }, undefined, 'a', 'markdown'],
    [{ name: 'README.md.txt' }, undefined, 'README.md', 'text'],
    [{ name: 'a.md.txt' }, { format: 'markdown' }, 'a', 'markdown'],
    [{ name: 'a' }, { format: 'markdown' }, 'a', 'markdown'],
    [{ name: 'a.txt' }, { format: 'markdown' }, 'a', 'text'],
    [{ name: 'a.md' }, {}, 'a', 'markdown'],
  ] as const)('identifies %j (known: %j)', (file, known, title, format) => {
    expect(identifyFile(file, known)).toEqual({ title, format })
  })
})
