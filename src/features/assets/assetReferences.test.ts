import { GFM, parser } from '@lezer/markdown'
import { describe, expect, it } from 'vitest'
import { blankAssetReferences, findAssetReferences, parseAssetAddress } from './assetReferences'

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const ref = (alt = 'foto', rest = '') => `![${alt}](drivepad-asset:${ID}${rest})`
const ids = (text: string) => findAssetReferences(text).map((r) => r.assetId)

describe('the address', () => {
  it('ID, with or without a width', () => {
    expect(parseAssetAddress(`drivepad-asset:${ID}`)).toEqual({ assetId: ID, width: null })
    expect(parseAssetAddress(`drivepad-asset:${ID}#w=400`)).toEqual({ assetId: ID, width: 400 })
    expect(parseAssetAddress(`drivepad-asset:${ID.toUpperCase()}`)?.assetId).toBe(ID)
  })
  it.each(['0', '-5', '4.5', 'abc', '', '400px', '1e3', ' 400', '4097', '99999999999'])('a width of "%s" is left out, and the image is still that one', (width) => {
    expect(parseAssetAddress(`drivepad-asset:${ID}#w=${width}`)).toEqual({ assetId: ID, width: null })
  })
  it('options of a future version do not hide the image', () => {
    expect(parseAssetAddress(`drivepad-asset:${ID}#align=center&w=300`)).toEqual({ assetId: ID, width: 300 })
  })
  it.each([
    'drivepad-asset:',
    'drivepad-asset:123',
    `drivepad-asset:${ID}0`,
    `drivepad-asset:${ID.slice(1)}`,
    `drivepad-asset:${ID.replace('0', 'g')}`,
    `drivepad-asset:${ID.replaceAll('-', '')}`,
    `drivepad-asset:${ID}/x`,
    `drivepad-asset:${ID}?w=400`,
    `drivepad-asset://${ID}`,
    `https://drivepad-asset:${ID}`,
    `https://exemplo.com/${ID}`,
    ID,
  ])('not an asset: %s', (address) => expect(parseAssetAddress(address)).toBeNull())
})

describe('in a document', () => {
  it('description, width and positions', () => {
    const text = `Olá 😀\n\n${ref('Planta da casa', '#w=400')} fim`
    const [found] = findAssetReferences(text)
    expect(found).toMatchObject({ assetId: ID, width: 400, alt: 'Planta da casa' })
    expect(text.slice(found.from, found.to)).toBe(ref('Planta da casa', '#w=400'))
    expect(text.slice(found.altFrom, found.altTo)).toBe('Planta da casa')
  })
  it('several, in order, the same one twice included', () => {
    const text = `${ref('a')}${ref('b', '#w=10')}\n- item ![c](drivepad-asset:${OTHER})\n> ![](drivepad-asset:${ID})`
    expect(findAssetReferences(text).map((r) => [r.alt, r.assetId, r.width])).toEqual([['a', ID, null], ['b', ID, 10], ['c', OTHER, null], ['', ID, null]])
  })
  it('descriptions with brackets, escaped characters, code and accents', () => {
    expect(findAssetReferences(ref('a \\[1\\] b')).map((r) => r.alt)).toEqual(['a [1] b'])
    expect(findAssetReferences(ref('a [1] b')).map((r) => r.alt)).toEqual(['a [1] b'])
    expect(findAssetReferences(ref('o `código` ç')).map((r) => r.alt)).toEqual(['o `código` ç'])
  })
  it('external images and links are not assets, even next to one', () => {
    const text = `![a](https://x.com/a.png) ![b](data:image/png;base64,AA) [c](https://x.com/drivepad-asset:${ID}) ${ref()} ![d](a.png)`
    expect(findAssetReferences(text)).toHaveLength(1)
  })
  it('nothing in an ordinary note', () => {
    expect(findAssetReferences('# Título\n\n**texto** [link](https://a.com) `x`')).toEqual([])
  })
})

/** The same images the visual editor would see: `[from, to]` of each one. */
function parsed(text: string) {
  const found: [number, number][] = []
  parser.configure(GFM).parse(text).iterate({
    enter: (node) => {
      const url = node.name === 'Image' ? node.node.getChild('URL') : null
      const source = text.slice(node.from, node.to)
      if (url && !source.includes('\n') && parseAssetAddress(text.slice(url.from, url.to).replace(/^<|>$/g, ''))) found.push([node.from, node.to])
    },
  })
  return found
}

describe('agrees with the Markdown parser of the visual editor', () => {
  it.each([
    ['alone', ref(), 1],
    ['a link, not an image', ref().slice(1), 0],
    ['only the address', `drivepad-asset:${ID}`, 0],
    ['between backticks', `Use \`${ref()}\` assim`, 0],
    ['between two backticks', `Use \`\` ${ref()} \` \`\` assim`, 0],
    ['after backticks that are closed', `\`a\` ${ref()} \`b\``, 1],
    ['after a backtick that is never closed', `um \` só ${ref()}`, 1],
    ['backticks of different paragraphs', `um \` só\n\n${ref()} e \` outro`, 1],
    ['after an escaped backtick', `\\\` ${ref()} \``, 1],
    ['fenced block', `antes\n\`\`\`md\n${ref()}\n\`\`\`\n${ref()}`, 1],
    ['fence of tildes, with backticks inside', `~~~\n\`\`\`\n${ref()}\n~~~\n${ref()}`, 1],
    ['fence never closed', `\`\`\`\n${ref()}\n\n${ref()}`, 0],
    ['a longer fence', `\`\`\`\`\n\`\`\`\n${ref()}\n\`\`\`\`\n${ref()}`, 1],
    ['fence in a quote', `> \`\`\`\n> ${ref()}\n> \`\`\`\n\n${ref()}`, 1],
    ['fence in a list', `- a\n\n  \`\`\`\n  ${ref()}\n  \`\`\`\n- ${ref()}`, 1],
    ['escaped', `\\${ref()}`, 0],
    ['an escaped slash before it', `\\\\${ref()}`, 1],
    ['with a title', `![a](drivepad-asset:${ID}#w=20 "título")`, 1],
    ['in angle brackets', `![a](<drivepad-asset:${ID}>)`, 1],
    ['a space after the bracket', `![a] (drivepad-asset:${ID})`, 0],
    ['something after the address', `![a](drivepad-asset:${ID} x)`, 0],
    ['never closed', `![a](drivepad-asset:${ID}`, 0],
    ['an unpaired bracket in the description', `![a [b](drivepad-asset:${ID})`, 0],
    ['inside a link', `[${ref()}](https://a.com)`, 1],
    ['bold, in a heading, in a table', `## **${ref()}**\n\n| a |\n|---|\n| ${ref()} |`, 2],
    ['a list item ends the code left open before it', `um \` só\n- ${ref()} e \``, 1],
    ['a quote does too', `um \` só\n> ${ref()} e \``, 1],
    ['code over two lines', `um \` só\n${ref()} e \``, 0],
    ['indented by four spaces', `antes\n\n    ${ref()}\n\n${ref()}`, 1],
    ['indented at the very start', `    ${ref()}`, 0],
    ['indented by a tab, or by spaces and a tab', `\t${ref()}\n  \t${ref()}`, 0],
    ['three spaces are not code', `   ${ref()}`, 1],
    ['consecutive indented lines', `antes\n\n    ${ref()}\n    ${ref()}\n      ${ref()}\n\n${ref()}`, 1],
    ['indented lines with empty ones between', `    ${ref()}\n\n\n    ${ref()}\n   \n    ${ref()}`, 0],
    ['text right after indented code', `    ${ref()}\n${ref()}\n\n    ${ref()}\n${ref()}`, 2],
    ['indented right after text: still that paragraph', `texto\n    ${ref()}\n        ${ref()}`, 2],
    ['code, text and its continuation', `    ${ref()}\ntexto\n    ${ref()}\n\n    ${ref()}`, 1],
    ['after a heading, a rule and a fenced block', `# T\n    ${ref()}\n\n---\n    ${ref()}\n\`\`\`\nx\n\`\`\`\n    ${ref()}\n${ref()}`, 1],
    ['after an underlined heading', `T\n===\n    ${ref()}\n\nT\n---\n    ${ref()}`, 0],
    ['second paragraph of a list item', `- a\n\n    ${ref()}\n\n1. a\n\n    ${ref()}`, 2],
    ['code in a list item', `- a\n\n      ${ref()}\n\n  ${ref()}`, 1],
    ['nested items are not code', `- a\n    - ${ref()}\n        - ${ref()}\n\n          ${ref()}`, 3],
    ['an item that begins with code', `-     ${ref()}\n- ${ref()}`, 1],
    ['after an item left empty', `- \n\n    ${ref()}`, 0],
    ['after an item with only spaces in it', `-     \n\n    ${ref()}`, 1],
    ['the same, with spaces in the empty line and more text', `-     \n    \n    texto\n      ${ref()}`, 1],
    ['an empty item of another kind does not end a paragraph', `  - a\n1. \n\t\n\t${ref()}`, 1],
    ['nor does one in the middle of its lazy lines', `1. ${ref()}\n-     \n${ref()}\n- \n    texto ${ref()}`, 3],
    ['after the list is over', `- a\n\nfim\n\n    ${ref()}`, 0],
    ['code in a quote', `>     ${ref()}\n> ${ref()}\n>\n>     ${ref()}`, 1],
    ['a quote with three spaces', `>    ${ref()}`, 1],
    ['a fence indented by four spaces opens nothing', `    \`\`\`\n\n${ref()}`, 1],
    ['nor in the middle of a paragraph', `texto\n    \`\`\`\n${ref()}\n\n${ref()}`, 2],
    ['a backtick in indented code closes nothing', `a \` b\n\n    \`\n\n${ref()} \``, 1],
    ['an invalid ID', '![a](drivepad-asset:123)', 0],
  ])('%s', (_, text, count) => {
    const mine = findAssetReferences(text).map((r) => [r.from, r.to])
    expect(mine).toEqual(parsed(text))
    expect(mine).toHaveLength(count)
  })

  it.each([
    // [what it is, the text, descriptions of the images that are recognized]
    ['in a quote, never closed', '> A\n> ```\n> B\n\nC', 'AC'],
    ['in a quote, never closed, text right after it', '> ```\n> B\nC\n> D', 'CD'],
    ['in a quote, never closed, an empty line and another quote', '> ```\n> B\n\n> C', 'C'],
    ['in a list, never closed', '- A\n- ```\n  B\n\n  B\n\nC', 'AC'],
    ['in a list, never closed, the next item', '- ```\n  B\n- C\n  D', 'CD'],
    ['in a numbered list, never closed', '1. ```\n   B\n2. C', 'C'],
    ['in a nested item, the outer one goes on', '- A\n  - ```\n    B\n  C\n- D', 'ACD'],
    ['in a list in a quote, the quote goes on', '> - ```\n>   B\n> C\n\nD', 'CD'],
    ['in a list in a quote, both end', '> - ```\n>   B\nC', 'C'],
    ['in a quote in a list, the item goes on', '- > ```\n  > B\n  C\n\nD', 'CD'],
    ['in a quote in a list, the next item', '- > ```\n  > B\n- C', 'C'],
    ['in a quote in a quote', '> > ```\n> > B\n> C', 'C'],
    ['closed, in a quote', '> A\n> ```\n> B\n> ```\n> C\n\nD', 'ACD'],
    ['closed, in a list', '- A\n  ```\n  B\n  ```\n  C\n- D', 'ACD'],
    ['closed, in a list in a quote', '> - ```\n>   B\n>   ```\n>   C\n> D', 'CD'],
    ['not closed by a fence outside the quote, which opens another', '> ```\n> B\n```\nB\n```\nC', 'C'],
    ['nor by one outside the item', '- ```\n  B\n```\nB', ''],
    ['nor by one in a quote or an item, outside of which it is', '```\nB\n> ```\nB\n- ```\nB\n```\nC', 'C'],
    ['with a language', '> ```js\n> B\n\n- ~~~ md título\n  B\n\n```ts\nB\n```\nC', 'C'],
    ['a language does not close it', '```\nB\n```js\nB\n```\nC', 'C'],
    ['backticks after it: not a fence', '``` a`b\nA', 'A'],
    ['closed by as many backticks or more, not by fewer', '````\nB\n```\nB\n`````\nC', 'C'],
    ['two are not a fence', '``\nA', 'A'],
    ['closed only by its own character', '~~~\nB\n```\nB\n~~~\nC', 'C'],
    ['closed with up to three spaces before it, and any after', '```\nB\n   ```  \t\nC', 'C'],
    ['not closed with four', '```\nB\n    ```\nB', ''],
    ['the spaces count from the text of the item', '- ```\n  B\n     ```\n  C\n- ```\n  B\n      ```\n  B\n- D', 'CD'],
    ['opened with three spaces before it', '   ```\nB\n```\nC', 'C'],
    ['an empty line in it', '- ```\n\n  B\n\n  ```\n\n  C', 'C'],
    ['never closed, in no quote or list', 'A\n```\nB\n\n- B\n\n> B', 'A'],
    ['paragraphs, lists, quotes and code in turn', 'A\n\n- B\n\n  ```\n  X\n  ```\n\n> C\n> ```\n> X\n\nD\n```\nX\n```\n1. E\n   > ```\n   > X\n\n   F\n\n        X\n\nG', 'ABCDEFG'],
    ['code indented in a quote, and a quote further in', '>     B\n    > B\n> C', 'C'],
    ['backticks opened in a paragraph end with it', '> a ` A\n\nb ` C', 'AC'],
    ['what is left of a run after an escaped backtick', '\\``A`', 'A'],
  ])('fenced: %s', (_, sketch, recognized) => check(sketch, recognized))

  it.each([
    ['in a div, with text before and after', 'A\n\n<div>\nX\n</div>\n\nB', 'AB'],
    ['in a section', '<section class="a">\nX\n</section>\n\nB', 'B'],
    ['in an article', '<article>\n  X\n</article>\n\nB', 'B'],
    ['in other elements', '<p>\nX\n\n<table><tr><td>X</td></tr></table>\n\n<h2>X</h2>\n\n<UL>\n<li>X\n\n<figure>X</figure>\n\nB', 'B'],
    ['in one line', '<div>X</div>\n\nB', 'B'],
    ['the block goes on after the closing tag, to an empty line', '<div>\nX\n</div>\nX\n\nB', 'B'],
    ['and ends there, even if the element does not', '<div>\nX\n\nA\n\n</div>\nX\n\nB', 'AB'],
    ['never closed', '<div>\nX\nX', ''],
    ['nested', '<div>\n  <section>\n    X\n  </section>\n  X\n</div>\n\nB', 'B'],
    ['details, with empty lines inside', '<details><summary>X</summary>\n\nA\n\n</details>\n\nB', 'AB'],
    ['right after a paragraph', 'A\n<div>\nX', 'A'],
    ['a closing tag alone, and one with no end', '</div>\nX\n\n<hr/>\nX\n\n<div\nX', ''],
    ['script, style, pre and textarea go on until closed', '<script>\nX\n\nX\n</script> X\nA\n\n<style>\n\nX</style>\nB\n\n<pre>\n\nX\n</pre>\nC\n\n<textarea>\n\nX\n</textarea>\nD', 'ABCD'],
    ['comment, over empty lines too', '<!-- X\n\nX -->\nA\n<!-- X -->\nB', 'AB'],
    ['comment never closed', 'A\n\n<!-- X\n\nX', 'A'],
    ['processing instruction, declaration and CDATA', '<?php\n\nX ?>\nA\n\n<!DOCTYPE html>\nB\n\n<![CDATA[\n\nX\n]]>\nC', 'ABC'],
    ['in a quote: an empty line there does not end it', '> <div>\n> X\n>\n> X\n\nB', 'B'],
    ['in a quote, the text after it', '> <div>\n> X\nB', 'B'],
    ['in a list', '- <div>\n  X\n\n  A\n- B\n- <div>\n  X\n- C', 'ABC'],
    ['in a quote in a list, and in a list in a quote', '- > <div>\n  > X\n  A\n\n> - <div>\n>   X\n> B', 'AB'],
    ['a comment ends with its quote', '> <!-- X\nA', 'A'],
    ['indented by four columns it is code, and does not begin a block', '    <div>\nA', 'A'],
    ['a fence in it is not one', '<div>\n```\nX\n```\n</div>\n\nA', 'A'],
    ['a fence never closed in it', '<div>\n```\nX\n</div>\n\nA', 'A'],
    ['a fence opened in it and closed after: the one after opens another', '<div>\n```\nX\n\nA\n```\nX', 'A'],
    ['in a fence, it is code', 'A\n```\n<div>\nX\n```\nB', 'AB'],
    ['a fence over a whole block', '```html\n<div>\n\nX\n\n</div>\n```\nA', 'A'],
    ['a fence closed inside what looks like HTML', '```\n<!--\nX\n```\nA\n-->\nB', 'AB'],
    ['backticks in it close nothing outside', 'a ` A\n<div>`</div>\n\nB `', 'AB'],
    ['inline tags', '<span>A</span> e <b>B</b>\n\ntexto <em class="x">C</em><br>\nD', 'ABCD'],
    ['a tag of any kind alone in its line does begin a block', '<span>\nX\n</span>\n\nA\n\n<foo bar="x">\nX', 'A'],
    ['but not in the middle of a paragraph', 'A\n<span>\nB\n</span>\nC', 'ABC'],
    ['block elements in the middle of a line', 'texto <div> A\nB </div>', 'AB'],
    ['addresses', '<https://exemplo.com/div>\nA\n\n<a@b.com>\nB', 'AB'],
    ['what only looks like tags', 'a < b\nA\n\n<3 B\n\n<>\nC\n\n< div>\nD\n\n<divã>\nE\n\n<1>\nF\n\n&lt;div&gt;\nG', 'ABCDEFG'],
  ])('HTML: %s', (_, sketch, recognized) => check(sketch, recognized))

  it.each([
    ['around an image, with others before and after', 'A <!-- X --> B', 'AB'],
    ['before an image, and after it', '<b>x</b> <!-- nota --> A\n\nB <!-- nota -->', 'AB'],
    ['in the middle of a paragraph', 'Texto antes <!-- X --> texto depois.', ''],
    ['with nothing around it', 'a<!--X-->A', 'A'],
    ['over two lines, and over several', 'A <!-- x\nX --> B\n\nC <!--\nX\ntexto X\n--> D', 'ABCD'],
    ['several images in one', 'A <!-- X X\nX\nX --> B', 'AB'],
    ['several in one document, and in one line', 'A <!-- X --> B <!-- X --> C\n<!-- X -->\nD\n\nE <!-- X\nX --> F', 'ABCDEF'],
    ['never closed: it is text', 'A <!-- B\nC', 'ABC'],
    ['the paragraph ends before it is closed', 'A <!-- B\n\nC --> D', 'ABCD'],
    ['a heading, a fence, a block of HTML or another item end it too', '# A <!-- B\nC -->\n\nD <!-- E\n```\nX -->\n```\nF <!-- G\n<div>\nX -->\n\n- H <!-- I\n- J -->', 'ABCDEFGHIJ'],
    ['closed by the first mark', 'A <!-- <!-- X --> B --> C', 'ABC'],
    ['hyphens in it', 'A <!-- x -- X - -> X ---> B', 'AB'],
    ['empty ones', 'a <!--> A --> b <!---> B --> c <!----> C', 'ABC'],
    ['in a quote', '> a <!-- X --> A\n> b <!-- X\n> X --> B\n\nC', 'ABC'],
    ['in a quote, closed in a line without its mark', '> a <!-- X\nX --> A', 'A'],
    ['in a quote that ends', '> a <!-- A\n\nB -->', 'AB'],
    ['in a list', '- a <!-- X --> A\n- b <!-- X\n  X --> B\n- [ ] <!-- X --> C', 'ABC'],
    ['in the second paragraph of an item', '- A\n\n  b <!-- X\n  X --> B\n\n  C\n- D', 'ABCD'],
    ['in a list in a quote', '> - a <!-- X\n>   X --> A\n> - B', 'AB'],
    ['in bold text, and in a heading', '**a <!-- X --> A**\n\n# b <!-- X --> B', 'AB'],
    ['in code, it is code', 'a `<!--` A -->\n\n```\n<!--\n```\nB -->\n\n    <!--\n\nC -->', 'ABC'],
    ['right before and after a block of code', 'a <!-- X -->\n```\nX\n```\nA <!-- X -->\n\n    X\n\nB', 'AB'],
    ['backticks in it are not code', 'a <!-- ` --> A ` B', 'AB'],
    ['code that begins before it goes on', 'a ` <!-- ` A --> `X`', 'A'],
    ['code closed in it was open before', 'a ` X <!-- ` A -->', 'A'],
    ['next to a block of HTML', 'a <!-- X --> A\n<div>\nX <!--\n</div>\n\nB --> C', 'ABC'],
    ['what only looks like one', 'a < !-- A -->\n\nb <!- B -->\n\nc <! -- C -->\n\nd &lt;!-- D -->\n\n--> E <--', 'ABCDE'],
    ['escaped', 'a \\<!-- A -->\n\nb \\\\<!-- X --> B', 'AB'],
    ['external images change nothing', '![x](https://a.b/c.png) <!-- X ![x](https://a.b/c.png) --> A ![x](https://a.b/c.png)', 'A'],
  ])('comment: %s', (_, sketch, recognized) => check(sketch, recognized))

  it('a comment in the description is part of it; one that goes past it is not', () => {
    expect(findAssetReferences(ref('a <!-- b --> c')).map((r) => r.alt)).toEqual(['a <!-- b --> c'])
    const past = `${ref('a <!-- b')} --> ${ref('c')}`
    expect(findAssetReferences(past).map((r) => r.alt)).toEqual(['c'])
    for (const text of [ref('a <!-- b --> c'), past]) expect(findAssetReferences(text).map((r) => [r.from, r.to])).toEqual(parsed(text))
  })

  const head = '| a | b | c |\n|---|---|---|\n'
  it.each([
    ['opened in a cell and closed in another, the image between them', `${head}| <!-- | A | --> |`, 'A'],
    ['the image in the cell where it is opened, or closed', `${head}| <!-- A | x | B --> |`, 'AB'],
    ['images before and after', `A\n\n${head}| B <!-- | C | --> D |\n| E | x | F |\n\nG`, 'ABCDEFG'],
    ['many cells between', '| a | b | c | d | e | f |\n|---|---|---|---|---|---|\n| <!-- | A | x | B C | | --> D |', 'ABCD'],
    ['opened in a row and closed in another', `${head}| <!-- | A | x |\n| B | x | C |\n| --> | D | x |`, 'ABCD'],
    ['never closed', `${head}| <!-- A | B | C |\n| D | x | x |\n\nE`, 'ABCDE'],
    ['opened in the header', '| <!-- A | B | --> C |\n|---|---|---|\n| --> D | x | x |', 'ABCD'],
    ['opened before the table, and closed after', `a <!-- A\n${head}| B --> | C | x |\n\nD -->`, 'ABCD'],
    ['whole, in one cell', `${head}| <!-- nota --> | A | x |`, 'A'],
    ['around an image, in one cell', `${head}| <!-- X --> | A | a <!-- X --> |`, 'A'],
    ['with text and images around it in the cell', `${head}| A <!-- X --> B | texto <!-- X X --> C | D |`, 'ABCD'],
    ['empty ones', `${head}| <!--> A --> | <!---> B | <!----> C --> |`, 'ABC'],
    ['several in one cell, and in one row', `${head}| A <!-- X --> B <!-- X --> C | <!-- X --> | <!-- X --> D |`, 'ABCD'],
    ['an escaped pipe does not end the cell', `${head}| a <!-- X \\| X --> A | B | x |`, 'AB'],
    ['empty cells, and rows with more or fewer of them', `${head}|  | <!-- | | A | --> |\n| <!-- B\n||<!--|C|\n| | | |\nD --> |`, 'ABCD'],
    ['no pipes at the ends', 'a | b | c\n---|:-:|--:\nx <!-- | A | --> B', 'AB'],
    ['one column', '| a |\n|---|\n| <!-- |\n| A --> |', 'A'],
    ['in a quote', `> | a | b |\n> |---|---|\n> | <!-- | A --> |\n> | <!-- X --> | B |\n\nC`, 'ABC'],
    ['in a list', `- | a | b |\n  |---|---|\n  | <!-- | A --> |\n  | <!-- X --> | B |\n- C`, 'ABC'],
    ['in a list in a quote', `> - | a | b |\n>   |---|---|\n>   | <!-- | A --> |\n> - B`, 'AB'],
    ['right after a paragraph that is not part of it', 'texto\na <!-- A\n| a | b |\n|---|---|\n| <!-- | B --> |', 'AB'],
    ['next to code', `\`\`\`\n${head}| <!-- | X | --> |\n\`\`\`\n${head}| <!-- | A | --> |\n\`\`\`\nX\n\`\`\`\nB`, 'AB'],
    ['next to other comments', `a <!-- X\nX --> A\n\n${head}| <!-- | B | --> |\n<!-- X -->\nC <!-- X --> D`, 'ABCD'],
    ['next to a block of HTML', `${head}| <!-- | A | --> |\n<div>\n| X |\n\nB`, 'AB'],
    ['not a table: the second line has another number of cells', '| a <!-- X | b |\n|---|\n| X --> A |', 'A'],
    ['not a table: there is no second line', '| a <!-- X | X |\n| X | --> A |', 'A'],
    ['not a table: pipes in a paragraph', 'a | b <!-- X | X --> A', 'A'],
    ['underlined, it is a heading and not a table', `| a <!-- | b |\n|---|---|\n| X --> | A |\n---\nB`, 'AB'],
    ['a row that ends with a backslash', `${head}| <!-- | A | --> \\`, 'A'],
    ['external images change nothing', `${head}| <!-- | ![x](https://a.b/c.png) | --> |\n| ![x](https://a.b/c.png) | A | x |`, 'A'],
  ])('comment in a table: %s', (_, sketch, recognized) => check(sketch, recognized))

  /** Each capital letter alone stands for an image with that description; `recognized`, the ones there should be. */
  function check(sketch: string, recognized: string) {
    const text = sketch.replace(/(?<![a-zA-Z])[A-Z](?![a-zA-Z])/g, (letter) => ref(letter))
    const mine = findAssetReferences(text)
    expect(mine.map((r) => r.alt).join('')).toBe(recognized)
    expect(mine.map((r) => [r.from, r.to])).toEqual(parsed(text))
  }

  /** The documents, among many put together at random, in which the two do not see the same images. */
  function disagreements(seed: number, documents: number, build: (random: (n: number) => number) => string) {
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    return Array.from({ length: documents }, () => build(random)).filter(
      (text) => JSON.stringify(findAssetReferences(text).map((r) => [r.from, r.to])) !== JSON.stringify(parsed(text)),
    )
  }
  const lines = (starts: string[], rest: string[], most: number) => (random: (n: number) => number) =>
    Array.from({ length: 2 + random(most - 1) }, () => starts[random(starts.length)] + rest[random(rest.length)]).join('\n')

  it('in documents put together at random', () => {
    const pieces = [ref(), ref('b', '#w=9'), '`', '``', '\n', '\n\n', '\n```\n', '\n~~~\n', ' texto ', '\\', '[x](y)', '**', '\n> ', '\n- ', ']', '(', '!']
    expect(disagreements(7, 4000, (random) => Array.from({ length: 2 + random(9) }, () => pieces[random(pieces.length)]).join(''))).toEqual([])
  })

  it('in indented documents put together at random', () => {
    const starts = ['', '', ' ', '   ', '    ', '    ', '      ', '\t', '- ', '1. ', '> ', '  - ', '>     ', '# ', '-     ']
    expect(disagreements(11, 6000, lines(starts, [ref(), ref(), 'texto', `texto ${ref()}`, '', '', '---', '==='], 7))).toEqual([])
  })

  it('in fenced blocks, quotes and lists nested at random', () => {
    const starts = ['', '', '', ' ', '  ', '   ', '    ', '      ', '\t', '\t\t', '- ', '* ', '1. ', '2. ', '10) ', '  - ', '-     ', '-', '-\t', '1.   ', '> ', '> ', '>', '>   ', '>     ', '>\t', '  > ', '    > ', '> > ', '- - ', '> - ', '- > ', '# ']
    const rest = [ref(), ref(), 'texto', '', '', '---', '===', '-', '1.', '```', '```', '```js', '````', '``` ', '```  x', '```x`', '~~~', '~~~~ md', '`', '``', 'a ` b', '\\`', `\` ${ref()}`, `${ref()} \``]
    expect(disagreements(3, 8000, lines(starts, rest, 9))).toEqual([])
  })

  it('in HTML, fences, quotes and lists put together at random', () => {
    const starts = ['', '', '', '', ' ', '   ', '    ', '\t', '- ', '1. ', '> ', '> ', '  ', '- > ', '> - ', '>', 'texto ']
    const rest = [
      ref(), ref(), ref(), '', '', '', 'texto', '---', '```', '```', '~~~', '<div>', '</div>', '<section class="a">', '<article>', '<P>', '<hr/>', '<div', '<divx',
      `<div>${ref()}</div>`, `<span>${ref()}</span>`, '<span>', '</span>', '<b>x</b>', '<br>', '<a href="x" title=y>', '<foo bar>', '<foo bar> x', '<details><summary>x</summary>',
      '<!-- x', '<!-- x -->', '-->', '<script>', '</script>', '<pre>', '</pre> x', '<?php', '?>', '<!DOCTYPE html>', '<![CDATA[', ']]>',
      '<http://a.b>', '<a@b.co>', 'a < b > c', '<3', '<!x>', '<>', '</ div>',
    ]
    expect(disagreements(3, 8000, lines(starts, rest, 9))).toEqual([])
  })

  it('in comments, code and text put together at random', () => {
    const starts = ['', '', '', '', ' ', '    ', '\t', '- ', '1. ', '> ', '> ', '  ', '- > ', '> - ', '>', '# ', '- [ ] ', 'texto ', 'texto ', 'texto ']
    const bits = [
      ref(), ref(), ref(), ref(), ' <!-- ', ' <!-- ', '<!--', ' --> ', ' --> ', '-->', '<!-->', '<!--->', '<!---->', '\\<!--', '<!- ', '< !--', '<!', ' -- ', '--', '->', '>',
      '`', '``', '\\`', 'texto', ' ', '**', '[x](y)', '<b>', '![x](https://a.b/c.png)', ref('a <!-- b --> c'),
    ]
    const whole = ['', '', '', '```', '<div>', '</div>', '<pre>', '---', '===']
    const line = (random: (n: number) => number) => (random(4) ? Array.from({ length: 1 + random(5) }, () => bits[random(bits.length)]).join('') : whole[random(whole.length)])
    expect(disagreements(3, 8000, (random) => Array.from({ length: 1 + random(6) }, () => starts[random(starts.length)] + line(random)).join('\n'))).toEqual([])
  })

  it('in tables with comments put together at random', () => {
    const bits = [ref(), ref(), ref(), ref(), '<!--', '<!-- ', '-->', ' -->', '<!-- x -->', '<!-->', '<!---->', 'a', 'a', '', '', '\\|', '\\', '**']
    const around = ['', '', 'texto <!-- ', `texto --> ${ref()}`, 'texto', ref(), '```', '---', '===', '<div>', '- a', '> a', `    ${ref()}`, '<!-- x', '-->', 'texto | a <!--', '# t | u']
    const build = (random: (n: number) => number) => {
      const pick = (list: string[]) => list[random(list.length)]
      const row = (cells: number) => {
        // Some have a cell more, or less, than the header.
        const text = Array.from({ length: cells + (random(5) ? 0 : random(3) - 1) }, () => Array.from({ length: 1 + random(3) }, () => pick(bits)).join(' ')).join(random(4) ? ' | ' : '|')
        return random(4) ? `| ${text} |` : random(2) ? text : `| ${text}`
      }
      const prefix = pick(['', '', '', '', '> ', '- ', '1. ', '> - ', '  '])
      const next = prefix.replace(/-|1\./, (marker) => ' '.repeat(marker.length))
      const cells = 1 + random(3)
      const delimiter = Array.from({ length: cells + (random(9) ? 0 : 1) }, () => pick(['---', ' - ', ':-:', '--:'])).join('|')
      return [
        ...Array.from({ length: random(3) }, () => (random(2) ? prefix : '') + pick(around)),
        prefix + row(cells),
        (random(12) ? next : '') + (random(4) ? `|${delimiter}|` : delimiter),
        ...Array.from({ length: random(4) }, () => (random(10) ? next : pick(['', '    ', '>'])) + row(cells)),
        ...Array.from({ length: random(4) }, () => (random(2) ? next : '') + pick(around)),
      ].join('\n')
    }
    expect(disagreements(3, 8000, build)).toEqual([])
  })

  it('stays quick with odd text', () => {
    const start = performance.now()
    findAssetReferences(`${'<a '.repeat(20_000)}\n\n<a${' b'.repeat(20_000)}\n\n<a${' '.repeat(50_000)}x\n\n${'<!--\n'.repeat(20_000)}${ref()}`)
    findAssetReferences(`a${' <!-- `'.repeat(20_000)}\n\na${' <!-- x --> `b`'.repeat(20_000)}${ref()}`)
    findAssetReferences(`${'!['.repeat(20_000)}${'`a'.repeat(5_000)}${'\\'.repeat(5_000)}${ref()}`)
    expect(performance.now() - start).toBeLessThan(1500)
  })
})

describe('for searching', () => {
  it('only the description is left, in the same position', () => {
    const text = `Antes ${ref('Praia', '#w=400')} depois`
    const blank = blankAssetReferences(text)
    expect(blank).toHaveLength(text.length)
    expect(blank.indexOf('Praia')).toBe(text.indexOf('Praia'))
    expect(blank.replace(/\s+/g, ' ')).toBe('Antes Praia depois')
  })
  it('everything else is exactly as it was', () => {
    const text = `![a](https://x.com/a.png) \`${ref()}\` ![b](drivepad-asset:123)`
    expect(blankAssetReferences(text)).toBe(text)
  })
  it('several IDs', () => expect(ids(ref() + ref())).toEqual([ID, ID]))
})
