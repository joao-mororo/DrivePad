// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (_id: string, code: string) => ({ svg: `<svg><text>${code}</text></svg>` })),
}))
vi.mock('mermaid', () => ({ default: { initialize: mermaid.initialize, render: mermaid.render } }))

// A fresh module (and cache) for each test.
const load = async () => {
  vi.resetModules()
  return import('./mermaidRender')
}

beforeEach(() => {
  mermaid.initialize.mockClear()
  mermaid.render.mockClear()
})
afterEach(() => vi.restoreAllMocks())

describe('settings', () => {
  it('strict security, limits, and settings no diagram can change', async () => {
    const { renderDiagram, MAX_DIAGRAM_CHARS } = await load()
    await renderDiagram('graph LR\n  a --> b', 'light')
    const config = mermaid.initialize.mock.calls[0][0]
    expect(config).toMatchObject({ startOnLoad: false, securityLevel: 'strict', maxTextSize: MAX_DIAGRAM_CHARS, maxEdges: 500, suppressErrorRendering: true, theme: 'default' })
    for (const key of ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'themeCSS', 'themeVariables', 'fontFamily', 'dompurifyConfig']) expect(config.secure).toContain(key)
    // Labels: nothing that is fetched from elsewhere.
    expect(config.dompurifyConfig.FORBID_TAGS).toEqual(expect.arrayContaining(['style', 'img', 'image', 'video', 'iframe', 'svg']))
    expect(config.dompurifyConfig.FORBID_ATTR).toEqual(expect.arrayContaining(['style', 'src', 'srcset']))
  })

  it('the dark theme when the app is dark', async () => {
    const { renderDiagram } = await load()
    await renderDiagram('graph LR\n  a --> b', 'dark')
    expect(mermaid.initialize.mock.calls[0][0]).toMatchObject({ theme: 'dark', darkMode: true })
  })
})

describe('drawing', () => {
  it('code over the limit is not handed to Mermaid', async () => {
    const { renderDiagram, MAX_DIAGRAM_CHARS } = await load()
    const result = await renderDiagram(`graph LR\n${'a --> b\n'.repeat(MAX_DIAGRAM_CHARS / 8)}`, 'light')
    expect(result).toEqual({ error: expect.stringContaining('limite') })
    expect(mermaid.render).not.toHaveBeenCalled()
  })

  it('shapes with an image from elsewhere are not handed to Mermaid (it would download it)', async () => {
    const { renderDiagram, outsideImage } = await load()
    for (const code of [
      'flowchart LR\n    A@{ img: "https://x.y/a.png", label: "a" }',
      "flowchart LR\n    A@{ label: 'a', img: '//x.y/a.png' }",
      'flowchart LR\n    A@{ img: http://x.y/a.png, h: 60 }',
      'flowchart LR\n    A@{ IMG : "  https://x.y/a.png" }',
    ]) {
      expect(outsideImage(code)).toBe(true)
      expect(await renderDiagram(code, 'light')).toEqual({ error: expect.stringContaining('img:') })
    }
    expect(mermaid.render).not.toHaveBeenCalled()
    // Images inside the note, and the word elsewhere, are fine.
    expect(outsideImage('flowchart LR\n    A@{ img: "data:image/png;base64,AAAA", label: "a" }')).toBe(false)
    expect(outsideImage('flowchart LR\n    A[img: foto] --> B@{ shape: rect }')).toBe(false)
  })

  it('the same code is drawn once', async () => {
    const { renderDiagram, cachedDiagram } = await load()
    const first = await renderDiagram('graph LR\n  a --> b', 'light')
    expect(await renderDiagram('graph LR\n  a --> b', 'light')).toBe(first)
    expect(cachedDiagram('graph LR\n  a --> b', 'light')).toBe(first)
    expect(mermaid.render).toHaveBeenCalledTimes(1)
  })

  it('one diagram at a time', async () => {
    const { renderDiagram } = await load()
    let running = 0
    let most = 0
    mermaid.render.mockImplementation(async (_id, code) => {
      most = Math.max(most, ++running)
      await new Promise((r) => setTimeout(r, 5))
      running--
      return { svg: `<svg>${code}</svg>` }
    })
    await Promise.all(['a', 'b', 'c'].map((c) => renderDiagram(`graph LR\n  ${c}`, 'light')))
    expect(most).toBe(1)
    expect(new Set(mermaid.render.mock.calls.map((c) => c[0])).size).toBe(3)
  })

  it('a mistake gives its message, cut short', async () => {
    const { renderDiagram } = await load()
    mermaid.render.mockRejectedValueOnce(new Error('Parse error on line 2:\n...\n---^\nExpecting X\nmore\nand more'))
    expect(await renderDiagram('graph LR\n  a -->', 'light')).toEqual({ error: 'Parse error on line 2:\n...\n---^\nExpecting X' })
  })

  it('without the library (offline before the first use): a clear message, and tried again later', async () => {
    vi.doMock('mermaid', () => {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/mermaid.core.js')
    })
    const { renderDiagram } = await load()
    expect(await renderDiagram('graph LR\n  a --> b', 'light')).toEqual({ error: expect.stringContaining('sem internet'), offline: true })
    vi.doMock('mermaid', () => ({ default: { initialize: mermaid.initialize, render: mermaid.render } }))
    expect(await renderDiagram('graph LR\n  a --> b', 'light')).toEqual({ svg: expect.any(String) })
  })

  it('a kind of diagram not yet downloaded, offline: a clear message, not remembered', async () => {
    const { renderDiagram } = await load()
    mermaid.render.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module: /assets/ganttDiagram.js'))
    expect(await renderDiagram('gantt\n  title x', 'light')).toEqual({ error: expect.stringContaining('sem internet'), offline: true })
    expect(await renderDiagram('gantt\n  title x', 'light')).toEqual({ svg: expect.any(String) })
  })
})

describe('kept for offline use', () => {
  // jsdom has no service worker: the page is said to have one, or not.
  const withWorker = (controller: object | null) => Object.defineProperty(navigator, 'serviceWorker', { value: { controller }, configurable: true })
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    vi.unstubAllGlobals()
  })

  it('after the first diagram, the other files are fetched once, one at a time, for the service worker to keep', async () => {
    withWorker({})
    const fetched: string[] = []
    let running = 0
    let most = 0
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url)
      most = Math.max(most, ++running)
      await new Promise((r) => setTimeout(r, 1))
      running--
      if (url.endsWith('diagram-files.json')) return new Response(JSON.stringify(['assets/pie-1.js', 'assets/gantt-2.js', 'https://x.y/a.js', '../b.js', 'assets/c.css']))
      return new Response('')
    })
    const { keepDiagramsOffline } = await load()
    await keepDiagramsOffline()
    await keepDiagramsOffline()
    expect(fetched).toEqual(['/diagram-files.json', '/assets/pie-1.js', '/assets/gantt-2.js'])
    expect(most).toBe(1)
    vi.unstubAllGlobals()
  })

  it('without a service worker, nothing is fetched ahead', async () => {
    withWorker(null)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { keepDiagramsOffline } = await load()
    await keepDiagramsOffline()
    expect(fetch).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('a failed list is asked for again later', async () => {
    withWorker({})
    const fetch = vi.fn(async () => new Response('', { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    const { keepDiagramsOffline } = await load()
    await keepDiagramsOffline()
    await keepDiagramsOffline()
    expect(fetch).toHaveBeenCalledTimes(2)
    vi.unstubAllGlobals()
  })
})

describe('what goes into the page', () => {
  const clean = async (svg: string) => {
    const { cleanSvg } = await load()
    const div = document.createElement('div')
    div.append(cleanSvg(svg))
    return div
  }

  it('no scripts, no event handlers', async () => {
    const div = await clean('<svg onload="alert(1)"><script>alert(2)</script><g onclick="alert(3)"><text>ok</text></g><foreignObject><div><img src="x" onerror="alert(4)"><iframe src="https://x.y"></iframe></div></foreignObject></svg>')
    expect(div.querySelector('script, iframe')).toBeNull()
    expect(div.innerHTML).not.toMatch(/on(load|click|error)=/)
    expect(div.textContent).toBe('ok')
  })

  it('nothing fetched from elsewhere; references inside the drawing are kept', async () => {
    const div = await clean(
      '<svg><style>@import url(https://x.y/a.css); .a{fill:url(https://x.y/p.png)} .b{fill:url(#grad)}</style>' +
        '<a href="javascript:alert(1)"><text>a</text></a><image href="https://x.y/i.png"/><use xlink:href="#arrow"/>' +
        '<path marker-end="url(#arrowhead)" style="fill:url(https://x.y/q.png)"/><set attributeName="href" to="javascript:alert(1)"/></svg>',
    )
    const html = div.innerHTML
    expect(html).not.toContain('x.y')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('@import')
    expect(html).toContain('url(#grad)')
    expect(div.querySelector('path')!.getAttribute('marker-end')).toBe('url(#arrowhead)')
    expect(div.querySelector('use')!.getAttribute('xlink:href')).toBe('#arrow')
    expect(div.querySelector('set')).toBeNull()
  })
})
