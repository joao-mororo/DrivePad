import { describe, expect, it } from 'vitest'
import { linkSource, normalizeLink, safeImage, safeLink } from './links'

describe('addresses', () => {
  it.each(['https://a.b/', 'http://a.b/', 'mailto:a@b.c', 'tel:+55119'])('allows %s', (url) => expect(safeLink(url)).toBe(url))
  it.each([
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' java\nscript:alert(1)', 'data:text/html,<script>', 'vbscript:x', 'file:///etc/passwd', 'blob:https://a/b', '/relativo', '',
  ])('refuses %j', (url) => expect(safeLink(url)).toBeNull())

  it('images: https or embedded raster only', () => {
    expect(safeImage('https://a.b/x.png')).toBe('https://a.b/x.png')
    expect(safeImage('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA')
    for (const url of ['http://a.b/x.png', 'data:image/svg+xml;base64,AAAA', 'javascript:1', 'x.png']) expect(safeImage(url)).toBeNull()
  })
  it('what the user types', () => {
    expect(normalizeLink('exemplo.com/a')).toBe('https://exemplo.com/a')
    expect(normalizeLink('localhost:3000')).toBe('https://localhost:3000/')
    expect(normalizeLink('eu@exemplo.com')).toBe('mailto:eu@exemplo.com')
    expect(normalizeLink('javascript:alert(1)')).toBeNull()
    expect(normalizeLink('  ')).toBeNull()
  })
  it('writes links that read back the same', () => {
    expect(linkSource('a', 'https://x.y/')).toBe('[a](https://x.y/)')
    expect(linkSource('a]b', 'https://x.y/(z)')).toBe('[a\\]b](<https://x.y/(z)>)')
    expect(linkSource('', 'https://x.y/')).toBe('[https://x.y/](https://x.y/)')
  })
})
