/**
 * Link and image addresses come from the document, which may have been written
 * anywhere: only these protocols ever reach the browser.
 */
const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])
const INLINE_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i

/** The address to open, or null when it is relative, malformed or not allowed (`javascript:`, `data:`, `file:`…). */
export function safeLink(raw: string): string | null {
  try {
    // The URL parser drops tabs and line breaks the way browsers do, so `java\nscript:` is seen for what it is.
    const url = new URL(raw.trim())
    return LINK_PROTOCOLS.has(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

/** Address for an <img>: https, or a raster image embedded in the document (never SVG). */
export function safeImage(raw: string): string | null {
  if (INLINE_IMAGE.test(raw.trim())) return raw.trim()
  const url = safeLink(raw)
  return url?.startsWith('https:') ? url : null
}

/** What the user typed in the link dialog: `exemplo.com` means https. Null when not allowed. */
export function normalizeLink(input: string): string | null {
  const raw = input.trim()
  if (!raw) return null
  if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(raw)) return safeLink(`mailto:${raw}`)
  const hasScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(raw)
  return safeLink(hasScheme ? raw : `https://${raw}`)
}

/** `[text](address)`, escaped so that it always reads back as the same link. */
export function linkSource(text: string, address: string, image = false): string {
  const label = (text.trim() || address).replace(/\s*\n\s*/g, ' ').replace(/[\\[\]]/g, '\\$&')
  const target = /[\s()<>]/.test(address) ? `<${address.replace(/[<>\n]/g, encodeURIComponent)}>` : address
  return `${image ? '!' : ''}[${label}](${target})`
}

/** Opens a link of the document in a new tab that has no access to the app. */
export function openLink(raw: string): boolean {
  const url = safeLink(raw)
  if (url) window.open(url, '_blank', 'noopener,noreferrer')
  return url !== null
}
