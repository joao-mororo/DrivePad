import type { Mermaid, MermaidConfig } from 'mermaid'

/**
 * Drawing of Mermaid diagrams for the visual editor. The library is only loaded when a note shows a diagram, and only
 * ever turns the code into an SVG to look at: nothing it produces is stored, the Markdown stays the only source.
 */

export type DiagramTheme = 'light' | 'dark'
export type DiagramResult = { svg: string } | { error: string; offline?: boolean }

/** Longer code is not handed to Mermaid at all (it is also its own limit, which a diagram cannot raise). */
export const MAX_DIAGRAM_CHARS = 20_000
const MAX_EDGES = 500

/**
 * Settings that the `%%{init: …}%%` directives inside a diagram cannot change. Mermaid already protects the first ones;
 * the others are written into the diagram's CSS, where a directive could otherwise fetch something from elsewhere.
 */
export const SECURE_KEYS = [
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'maxEdges',
  'suppressErrorRendering',
  'htmlLabels',
  'themeCSS',
  'themeVariables',
  'fontFamily',
  'altFontFamily',
  'darkMode',
  // How Mermaid cleans the labels: a directive could otherwise allow scripts in them.
  'dompurifyConfig',
]

/**
 * How Mermaid cleans the HTML of the labels before it puts them in the page to measure them, which happens before the
 * drawing comes back here: nothing that would be fetched from elsewhere (images, media, styles).
 */
const LABEL_CLEANING = {
  FORBID_TAGS: ['style', 'img', 'image', 'picture', 'source', 'video', 'audio', 'track', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'input', 'svg', 'math'],
  FORBID_ATTR: ['style', 'src', 'srcset', 'poster', 'background', 'xlink:href', 'formaction', 'action'],
}

export function mermaidConfig(theme: DiagramTheme): MermaidConfig {
  return {
    startOnLoad: false,
    // Labels are cleaned (DOMPurify), click handlers and links that run code are refused.
    securityLevel: 'strict',
    maxTextSize: MAX_DIAGRAM_CHARS,
    maxEdges: MAX_EDGES,
    // A failed diagram returns its error here; Mermaid does not draw its own error image anywhere.
    suppressErrorRendering: true,
    theme: theme === 'dark' ? 'dark' : 'default',
    darkMode: theme === 'dark',
    fontFamily: 'ui-sans-serif, system-ui, sans-serif',
    dompurifyConfig: LABEL_CLEANING,
    secure: SECURE_KEYS,
  }
}

/**
 * Shapes with an image (`A@{ img: "…" }`) are measured by Mermaid itself, which downloads the image first. Only images
 * written into the note (`data:image/…`) are drawn: an address elsewhere would be fetched just by opening the note.
 */
export function outsideImage(code: string): boolean {
  for (const [shape] of code.matchAll(/@\{[^}]*\}/g)) {
    for (const m of shape.matchAll(/\bimg\s*:\s*(?:"([^"]*)"|'([^']*)'|([^,}\s]*))/gi)) {
      if (!(m[1] ?? m[2] ?? m[3] ?? '').trim().toLowerCase().startsWith('data:image/')) return true
    }
  }
  return false
}

let library: Promise<Mermaid> | null = null
let configured: DiagramTheme | null = null

/**
 * Once a diagram has been drawn, the other files of Mermaid (one per kind of diagram) are fetched too, one at a time and
 * when the page is idle, so that the service worker keeps them: from then on any diagram is drawn offline. Without a
 * service worker (development, or a browser without one) nothing is fetched ahead.
 */
export const KEEP_OFFLINE_DELAY_MS = 5000
let keeping: Promise<void> | null = null
export function keepDiagramsOffline(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker?.controller) return Promise.resolve()
  keeping ??= (async () => {
    const base = import.meta.env.BASE_URL
    try {
      const response = await fetch(`${base}diagram-files.json`, { cache: 'no-cache' })
      if (!response.ok) throw new Error(String(response.status))
      const files = (await response.json()) as unknown
      if (!Array.isArray(files)) return
      for (const file of files) {
        if (typeof file === 'string' && /^assets\/[\w.-]+\.js$/.test(file)) await fetch(`${base}${file}`).catch(() => undefined)
      }
    } catch {
      // Tried again after the next diagram.
      keeping = null
    }
  })()
  return keeping
}

function load(): Promise<Mermaid> {
  library ??= import('mermaid').then(
    (m) => {
      setTimeout(() => void keepDiagramsOffline(), KEEP_OFFLINE_DELAY_MS)
      return m.default
    },
    (error: unknown) => {
      // Offline before the first use: the next diagram tries again.
      library = null
      throw error
    },
  )
  return library
}

/** The browser could not fetch a piece of the library (offline, or a version that no longer exists). */
function isLoadFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /dynamically imported module|Importing a module script failed|Failed to fetch|error loading dynamically|Unable to preload/i.test(message)
}

const OUTSIDE_URL = /url\(\s*(?!['"]?#)[^)]*\)/gi
const hasOutsideUrl = (value: string) => /url\(\s*(?!['"]?#)/i.test(value)

/**
 * A second check of what Mermaid returns, before it goes into the page: no scripts, no event handlers, and nothing
 * fetched from elsewhere (links, images, CSS). Only references inside the drawing itself (`#…`) are kept.
 */
export function cleanSvg(svg: string): DocumentFragment {
  const template = document.createElement('template')
  // Inside a template nothing runs and nothing is fetched.
  template.innerHTML = svg
  const content = template.content
  for (const el of [...content.querySelectorAll('script, iframe, object, embed, link, meta, base, audio, video, form, input, button, textarea')]) el.remove()
  for (const el of content.querySelectorAll('*')) {
    const tag = el.localName.toLowerCase()
    if ((tag === 'set' || tag.startsWith('animate')) && /href/i.test(el.getAttribute('attributeName') ?? '')) {
      el.remove()
      continue
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase()
      const value = attr.value.trim()
      if (name.startsWith('on')) el.removeAttribute(attr.name)
      else if ((name === 'href' || name === 'xlink:href' || name === 'src' || name === 'srcset' || name === 'action' || name === 'formaction') && !value.startsWith('#')) {
        el.removeAttribute(attr.name)
      } else if (hasOutsideUrl(value)) el.setAttribute(attr.name, value.replace(OUTSIDE_URL, 'none'))
    }
    if (tag === 'style') el.textContent = (el.textContent ?? '').replace(/@import[^;]*;?/gi, '').replace(OUTSIDE_URL, 'none')
  }
  return content
}

const results = new Map<string, DiagramResult>()
const CACHE_SIZE = 100
let queue: Promise<unknown> = Promise.resolve()
let nextId = 0

function remember(key: string, result: DiagramResult) {
  results.delete(key)
  results.set(key, result)
  if (results.size > CACHE_SIZE) results.delete(results.keys().next().value!)
}

/** What is already known for this code, without waiting. */
export function cachedDiagram(code: string, theme: DiagramTheme): DiagramResult | undefined {
  return results.get(`${theme}\n${code}`)
}

async function draw(code: string, theme: DiagramTheme): Promise<DiagramResult> {
  if (code.length > MAX_DIAGRAM_CHARS) return { error: `O diagrama passa do limite de ${MAX_DIAGRAM_CHARS.toLocaleString('pt-BR')} caracteres.` }
  if (outsideImage(code)) return { error: 'Imagens de outros endereços (img:) não são carregadas em diagramas. Use uma imagem data:image/….' }
  let mermaid: Mermaid
  try {
    mermaid = await load()
  } catch {
    return { error: 'Os diagramas ainda não estão disponíveis sem internet. Com internet, reabra o DrivePad para vê-los.', offline: true }
  }
  try {
    if (configured !== theme) {
      mermaid.initialize(mermaidConfig(theme))
      configured = theme
    }
    const { svg } = await mermaid.render(`drivepad-diagram-${nextId++}`, code)
    return { svg }
  } catch (error) {
    if (isLoadFailure(error)) return { error: 'Este tipo de diagrama ainda não está disponível sem internet. Com internet, reabra o DrivePad para vê-lo.', offline: true }
    const message = error instanceof Error ? error.message : String(error)
    return { error: message.split('\n').slice(0, 4).join('\n').slice(0, 500) || 'Erro no diagrama.' }
  }
}

/** Mermaid is not made to draw two diagrams at once: one after the other. */
export function renderDiagram(code: string, theme: DiagramTheme): Promise<DiagramResult> {
  const known = cachedDiagram(code, theme)
  if (known) return Promise.resolve(known)
  const result = queue.then(() => cachedDiagram(code, theme) ?? draw(code, theme))
  queue = result.catch(() => undefined)
  return result.then((r) => {
    // A failed download is tried again later, not remembered.
    if (!('offline' in r && r.offline)) remember(`${theme}\n${code}`, r)
    return r
  })
}
