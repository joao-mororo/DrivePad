import { describe, expect, it } from 'vitest'
import type { Folder } from '@/types/folder'
import type { Note, NoteFormat } from '@/types/note'
import { createPaletteSearch } from './paletteSections'
import { plainText } from './snippet'

const FILLER = 'Nada de interessante por aqui. '
const folders = new Map([['f', { id: 'f', name: 'Receitas', parentId: null } as Folder]])
function snippet(query: string, content: string, { title = 'Nota', folderId = null as string | null, format = 'markdown' as NoteFormat } = {}) {
  const note = { id: 'n', title, content, folderId, format } as Note
  const sections = createPaletteSearch().sections(`@${query}`, {
    notes: [note], folders, commands: [], recentIds: [], recentCommandIds: [], activeNote: null, previousNote: null, nameOf: (n) => n.title,
  })
  const item = sections[0]?.items[0]
  return item?.type === 'note' ? item.snippet : undefined
}

describe('what is shown', () => {
  it('a short piece from the middle of a long note, without cut words', () => {
    const text = snippet('orcamento', `${FILLER.repeat(500)}O Orçamento da reforma. ${FILLER.repeat(500)}`)!
    expect(text).toMatch(/^…\S.* O Orçamento da reforma\. .*…$/)
    expect(text.length).toBeLessThan(130)
  })
  it('the place with most of the terms, not the first one', () => {
    expect(snippet('leite ovos farinha', `Comprar leite. ${FILLER.repeat(20)}Faltam ovos e leite. ${FILLER.repeat(20)}Bolo: farinha, ovos e leite.`)).toContain('Bolo: farinha, ovos e leite')
  })
  it('the words together are better than apart', () => {
    expect(snippet('bom dia', `O dia foi bom. ${FILLER.repeat(20)}Disse bom dia.`)).toContain('Disse bom dia')
  })
  it('nothing when the title or the folder is the reason', () => {
    expect(snippet('viagem', 'A viagem foi boa', { title: 'Viagem' })).toBeNull()
    expect(snippet('receitas', 'Minhas receitas', { folderId: 'f' })).toBeNull()
    expect(snippet('vaigem', 'Outra coisa', { title: 'Viagem' })).toBeNull() // only resembles
  })
  it('with one term in the title, the piece is about the other', () => {
    expect(snippet('viagem hotel', `Viagem. ${FILLER.repeat(20)}Pagar o hotel.`, { title: 'Viagem' })).toContain('Pagar o hotel')
  })
  it('emoji and combined accents do not shift it', () => {
    expect(snippet('fim', `${'😀e\u0301'.repeat(600)} o fim`)).toBe('…o fim')
    expect(snippet('fim', `${'😀'.repeat(600)}fim`)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })
})

describe('Markdown', () => {
  it.each([
    ['## Título **forte** e *leve*', 'Título forte e leve'],
    ['> - [x] ~~feito~~ com `a*b*c`', 'feito com a*b*c'],
    ['- [ ] tarefa __importante__', 'tarefa importante'],
    ['**a *b* c** e snake_case_aqui, 2 * 3 * 4', 'a b c e snake_case_aqui, 2 * 3 * 4'],
    ['Ver [o site](https://a.com/x_(y)) e ![foto](f.png) <https://b.com>', 'Ver o site e foto https://b.com'],
    ['| Item | Preço |\n|---|:-:|\n| Pão | 5 |', 'Item · Preço Pão · 5'],
    ['antes\n```js\nconst a = **b** | c\n# d\n```\n***\ndepois \\*x\\*', 'antes const a = **b** | c # d depois *x*'],
  ])('%j', (markdown, plain) => expect(plainText(markdown)).toBe(plain))

  it('in the middle of a code block, marks are part of the code', () => {
    expect(snippet('alvo', `\`\`\`\n${'x = 1\n'.repeat(600)}y = **alvo** | z\n\`\`\`\n`)).toContain('y = **alvo** | z')
  })
  it('addresses between the words do not count as distance', () => {
    const link = (name: string) => `[${name}](https://exemplo.com/${'a'.repeat(120)})`
    expect(snippet('hotel voo', `Um hotel. ${FILLER.repeat(200)}${link('hotel')} e ${link('voo')}`)).toContain('hotel e voo')
  })
  it('a term hidden in an address is shown where it can be read, if there is such a place', () => {
    expect(snippet('praia', `[mapa](https://x.com/praia) ${FILLER.repeat(200)} Fomos à praia.`)).toContain('Fomos à praia.')
  })
  it('what is only in the address of a link is shown as written', () => {
    expect(snippet('exemplo', `${FILLER.repeat(10)}Veja [aqui](https://exemplo.com/pagina) depois.`)).toContain('[aqui](https://exemplo.com/pagina) depois.')
  })
  it('plain text notes are not Markdown', () => {
    expect(snippet('soma', 'a **soma** #1', { format: 'text' })).toBe('a **soma** #1')
  })
  it.each(['[', '*', '_', '`', '|', '<', '![](', '**a ', '> '])('a very long line of %j does not take long', (piece) => {
    const start = performance.now()
    plainText(piece.repeat(100_000 / piece.length))
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

describe('images kept by DrivePad', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const image = `![Planta da **casa**](drivepad-asset:${ID}#w=400)`

  it('only the description is searched and shown', () => {
    expect(snippet('planta', `Veja ${image} aqui`)).toBe('Veja Planta da casa aqui')
    for (const query of [ID, 'd9cb', 'w=400', 'drivepad-asset']) expect(snippet(query, `Veja ${image} aqui`)).toBeUndefined()
  })
  it('what comes after one is shown in the right place', () => {
    expect(snippet('orcamento', `${image} `.repeat(40) + 'O Orçamento final.')).toMatch(/O Orçamento final\.$/)
    expect(snippet('casa', `${FILLER.repeat(80)}${image}`)).toMatch(/Planta da casa$/)
  })
  it('in a plain-text note it is just text', () => {
    expect(snippet('d9cb', image, { format: 'text' })).toContain('d9cb')
  })
  it('a note that becomes Markdown is searched as such from then on', () => {
    const search = createPaletteSearch()
    const found = (format: NoteFormat) =>
      search.sections('@d9cb', { notes: [{ id: 'n', title: 'N', content: image, folderId: null, format } as Note], folders, commands: [], recentIds: [], recentCommandIds: [], activeNote: null, previousNote: null, nameOf: (n) => n.title }).length
    expect([found('text'), found('markdown')]).toEqual([1, 0])
  })
})
