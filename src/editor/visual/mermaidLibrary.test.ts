// @vitest-environment jsdom
import mermaid from 'mermaid'
import { beforeAll, describe, expect, it } from 'vitest'
import { mermaidConfig } from './mermaidRender'

// The real library, with the settings DrivePad gives it. It cannot draw here (jsdom measures no text), but it reads
// the code and applies the directives as in the browser.
beforeAll(() => mermaid.initialize(mermaidConfig('light')))

describe('the kinds of diagrams Mermaid reads', () => {
  it.each([
    ['flowchart', 'flowchart TD\n    A[Aplicação] --> B[Dashboard]\n    A --> C[Diário]\n    A --> D[Humor]'],
    ['sequence', 'sequenceDiagram\n    Alice->>Bob: Olá\n    Bob-->>Alice: Oi'],
    ['class', 'classDiagram\n    Animal <|-- Pato\n    Animal : +int idade'],
    ['state', 'stateDiagram-v2\n    [*] --> Ativo\n    Ativo --> [*]'],
    ['entity relationship', 'erDiagram\n    CLIENTE ||--o{ PEDIDO : faz'],
    ['gantt', 'gantt\n    title Plano\n    dateFormat YYYY-MM-DD\n    section A\n    Tarefa :a1, 2024-01-01, 3d'],
    ['pie', 'pie title Humor\n    "Bom" : 5\n    "Ruim" : 2'],
    ['journey', 'journey\n    title Dia\n    section Manhã\n      Café: 5: Eu'],
  ])('%s', async (_, code) => {
    await expect(mermaid.parse(code)).resolves.toBeTruthy()
  })

  it('a mistake is reported, not drawn', async () => {
    await expect(mermaid.parse('flowchart TD\n    A --> ')).rejects.toThrow()
    await expect(mermaid.parse('nada disso')).rejects.toThrow()
  })
})

describe('directives in the diagram', () => {
  it('cannot loosen the security or add CSS', async () => {
    const code = '%%{init: {"securityLevel": "loose", "startOnLoad": true, "maxTextSize": 999999999, "themeCSS": ".a{fill:url(https://x.y)}", "fontFamily": "x;} @import url(https://x.y)"}}%%\nflowchart TD\n    A --> B'
    await mermaid.parse(code)
    const config = mermaid.mermaidAPI.getConfig()
    expect(config.securityLevel).toBe('strict')
    expect(config.startOnLoad).toBe(false)
    expect(config.maxTextSize).toBe(20_000)
    expect(config.themeCSS ?? '').not.toContain('x.y')
    expect(config.fontFamily).not.toContain('x.y')
  })

  it('cannot change how the labels are cleaned', async () => {
    await mermaid.parse('%%{init: {"dompurifyConfig": {"ADD_TAGS": ["script", "img"], "FORBID_TAGS": []}}}%%\nflowchart TD\n    A --> B')
    const { dompurifyConfig } = mermaid.mermaidAPI.getConfig()
    expect(dompurifyConfig?.ADD_TAGS).toBeUndefined()
    expect(dompurifyConfig?.FORBID_TAGS).toContain('img')
  })

  it('may still choose one of the themes', async () => {
    await mermaid.parse('%%{init: {"theme": "forest"}}%%\nflowchart TD\n    A --> B')
    expect(mermaid.mermaidAPI.getConfig().theme).toBe('forest')
  })
})
