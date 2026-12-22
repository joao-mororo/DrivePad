import { afterEach, describe, expect, it, vi } from 'vitest'
import { countWords, createWordCounter } from './wordCount'

describe('countWords', () => {
  it('an empty note, or only spaces and line breaks, has none', () => {
    expect(countWords('')).toBe(0)
    expect(countWords('   \n\n\t \n')).toBe(0)
  })

  it('one word, and several', () => {
    expect(countWords('DrivePad')).toBe(1)
    expect(countWords('DrivePad é simples.')).toBe(3)
  })

  it('accents and Portuguese letters', () => {
    expect(countWords('Não é difícil.')).toBe(3)
    expect(countWords('ação, coração, pão, avô, d’água')).toBe(5)
  })

  it('punctuation and symbols alone are not words', () => {
    expect(countWords('Olá, mundo!')).toBe(2)
    expect(countWords('— ... !? ; : ( ) " \' * # & %')).toBe(0)
  })

  it('spaces and line breaks in any number add nothing', () => {
    expect(countWords('um   dois\n\n\n   três\t\tquatro\n')).toBe(4)
    expect(countWords('um\ndois')).toBe(2)
  })

  it('Markdown symbols do not count: headings, bold, italics, lists, quotes, code, tables', () => {
    expect(countWords('# Título\n\n## Outro título')).toBe(3)
    expect(countWords('**negrito** e *itálico* e _também_ e ~~riscado~~')).toBe(7)
    expect(countWords('- um\n* dois\n1. três\n- [ ] quatro\n- [x] cinco\n  12) seis\n3. [X] sete\n> 4. oito')).toBe(8)
    expect(countWords('Em 2026 foram 3. Depois, 1. ok')).toBe(7) // numbers in the middle of a line stay
    expect(countWords('> citação\n\n`código`\n\n---\n\n| a | b |\n|---|---|')).toBe(4)
  })

  it('a link counts its text, not where it points; an image its description, not its file', () => {
    expect(countWords('Veja [o site](https://exemplo.com/uma/pagina) hoje')).toBe(4)
    expect(countWords('[site](https://exemplo.com "Título do site")')).toBe(1)
    expect(countWords('![foto da praia](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c)')).toBe(3)
    expect(countWords('![](asset:3f2a9c1e-7b4d-4e8a-9c1f-2d3e4f5a6b7c)')).toBe(0)
  })

  it('numbers and URLs written in the text: as the segmenter splits them', () => {
    expect(countWords('245 palavras em 2026')).toBe(4)
    expect(countWords('3,14 e 1.000')).toBe(3)
    expect(countWords('https://exemplo.com')).toBe(2)
    expect(countWords('fim-de-semana')).toBe(3)
  })

  it('lone emojis are not words', () => {
    expect(countWords('😀')).toBe(0)
    expect(countWords('😀 🎉 👍🏽')).toBe(0)
    expect(countWords('bom dia ☀️')).toBe(2)
  })

  it('a long line counts the same as in pieces: no word is cut', () => {
    const line = 'palavra '.repeat(3000) + 'x'.repeat(2500) + ' fim'
    expect(countWords(line)).toBe(3002)
    expect(countWords('a'.repeat(5000))).toBe(1)
  })
})

describe('createWordCounter', () => {
  it('a large note: as each letter is typed, the count follows without counting all again', () => {
    const paragraph = 'Lorem ipsum dolor sit amet, **consectetur** adipiscing elit. Não é [difícil](https://x.com).\n'
    let text = paragraph.repeat(10_000) // about 1 MB
    const count = createWordCounter()
    expect(count(text)).toBe(110_000)
    const started = performance.now()
    for (let i = 0; i < 20; i++) {
      text = text.slice(0, 5000) + ` nova${i}` + text.slice(5000)
      expect(count(text)).toBe(110_001 + i)
    }
    // The whole text at once takes seconds here; one paragraph again is milliseconds.
    expect((performance.now() - started) / 20).toBeLessThan(50)
  })

  it('the same text again is not counted again', () => {
    const count = createWordCounter()
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment')
    expect(count('um dois\ntrês')).toBe(3)
    expect(count('um dois\ntrês')).toBe(3)
    expect(count('um dois\ntrês quatro')).toBe(4)
    expect(segment).toHaveBeenCalledTimes(3)
  })
})

describe('without Intl.Segmenter', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('runs of letters and numbers', async () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined })
    vi.resetModules()
    const { countWords: fallback } = await import('./wordCount')
    expect(fallback('')).toBe(0)
    expect(fallback('Olá, mundo!')).toBe(2)
    expect(fallback('Não é difícil, d’água 245 😀')).toBe(5)
    expect(fallback('# **Título** [link](https://exemplo.com)')).toBe(2)
  })
})
