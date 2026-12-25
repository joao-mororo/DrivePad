import { describe, expect, it } from 'vitest'
import { toFileName } from '@/features/notes/noteRules'
import { freeFileTitle, MAX_TEXT_FILE_BYTES, noteNameFor, readText, TEXT_FILE_TYPES } from './textFiles'

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...new TextEncoder().encode(p)] : p)))

describe('reading a file as text', () => {
  it('gives the text exactly as it is: accents, CRLF, a BOM, emoji, control characters of logs', () => {
    const text = 'Olá, João!\r\nção — 😀\r\n\x1b[31merro\x1b[0m\tfim'
    expect(readText(bytes(text))).toEqual({ ok: true, text })
    // The BOM stays, so saving writes it back.
    expect(readText(bytes([0xef, 0xbb, 0xbf], 'a'))).toEqual({ ok: true, text: '\ufeffa' })
    expect(readText(new Uint8Array())).toEqual({ ok: true, text: '' })
  })

  it('refuses what is not text, whatever the extension says', () => {
    // PNG, PDF with binary streams, ZIP (docx): all have NUL.
    expect(readText(bytes([0x89], 'PNG\r\n\x1a\n', [0, 0, 0, 13]))).toEqual({ ok: false, reason: 'binary' })
    expect(readText(bytes('%PDF-1.7\n', [0xe2, 0xe3, 0, 0xd3]))).toEqual({ ok: false, reason: 'binary' })
    expect(readText(bytes('PK', [3, 4, 20, 0]))).toEqual({ ok: false, reason: 'binary' })
  })

  it('refuses text in other encodings: it could not be saved back unchanged', () => {
    // Windows-1252 "ção", and UTF-16 with its BOM.
    expect(readText(new Uint8Array([0x63, 0xe7, 0xe3, 0x6f]))).toEqual({ ok: false, reason: 'encoding' })
    expect(readText(new Uint8Array([0xff, 0xfe, 0x61, 0x00]))).toEqual({ ok: false, reason: 'encoding' })
    expect(readText(new Uint8Array([0xfe, 0xff, 0x00, 0x61]))).toEqual({ ok: false, reason: 'encoding' })
  })

  it('refuses a file over the limit', () => {
    expect(readText(new Uint8Array(MAX_TEXT_FILE_BYTES + 1))).toEqual({ ok: false, reason: 'too-large' })
  })
})

describe('the note a file becomes', () => {
  const fileOf = (name: string) => {
    const n = noteNameFor(name)
    return { ...n, file: toFileName({ ...n, remoteName: null }) }
  }

  it('Markdown and .txt work as any note, with the extension as it is written', () => {
    expect(fileOf('Relatório final.md')).toEqual({ title: 'Relatório final', format: 'markdown', newFileExtension: '.md', file: 'Relatório final.md' })
    expect(fileOf('LEIA-ME.MARKDOWN')).toMatchObject({ title: 'LEIA-ME', format: 'markdown', file: 'LEIA-ME.MARKDOWN' })
    expect(fileOf('notas.TXT')).toMatchObject({ title: 'notas', format: 'text', file: 'notas.TXT' })
  })

  it('any other file is plain text named exactly as it was', () => {
    for (const name of ['dados.json', 'página inicial.html', 'estilo.css', 'app.ts', 'feed.xml', 'tabela de preços.csv', 'docker-compose.yml', 'servidor.log', 'Makefile', '.env', 'a.b.c.yaml']) {
      expect(fileOf(name), name).toMatchObject({ format: 'text', newFileExtension: '', file: name, title: name })
    }
  })

  it('names written by macOS (decomposed accents) are kept composed, as typed everywhere else', () => {
    expect(noteNameFor('Ac\u0327a\u0303o.json').title).toBe('Ação.json')
  })

  it('a name Windows could not have, or too long, changes only where it must: never the extension', () => {
    expect(noteNameFor('a:b?.json').title).toBe('a b.json')
    const long = noteNameFor(`${'x'.repeat(300)}.json`).title
    expect(long).toMatch(/^x+\.json$/)
    expect(long.length).toBe(120)
  })

  it('a free title keeps the extension at the end: "dados 2.json"', () => {
    const json = noteNameFor('dados.json')
    expect(freeFileTitle(json, [])).toBe('dados.json')
    expect(freeFileTitle(json, ['Dados.JSON'])).toBe('dados 2.json')
    expect(freeFileTitle(json, ['dados.json', 'dados 2.json'])).toBe('dados 3.json')
    expect(freeFileTitle(noteNameFor('Makefile'), ['Makefile'])).toBe('Makefile 2')
    // Markdown and .txt are numbered by the repository, as every note.
    expect(freeFileTitle(noteNameFor('notas.md'), ['notas'])).toBe('notas')
  })
})

describe('the kinds offered to the system', () => {
  it('cover what was asked, each extension once, written as the manifest needs', () => {
    const all = Object.values(TEXT_FILE_TYPES).flat()
    for (const ext of ['.md', '.txt', '.json', '.html', '.htm', '.css', '.js', '.ts', '.xml', '.csv', '.yaml', '.yml', '.log']) expect(all).toContain(ext)
    expect(new Set(all).size).toBe(all.length)
    for (const ext of all) expect(ext).toMatch(/^\.[a-z0-9]{1,15}$/)
    for (const mime of Object.keys(TEXT_FILE_TYPES)) expect(mime).toMatch(/^[a-z]+\/[a-z0-9.+-]+$/)
  })
})
