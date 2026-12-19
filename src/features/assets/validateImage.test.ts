import { describe, expect, it } from 'vitest'
import { fileOf, gif, join, JPEG, jpegTurned, png, pngChunk, pngHeader, pngOf, WEBP } from '@/test/images'
import { IMAGE_MAX_BYTES, IMAGE_MAX_PIXELS, IMAGE_MAX_SIDE } from './assetLimits'
import { validateImage } from './validateImage'

const text = (content: string, name = 'a.png', type = 'image/png') => new File([content], name, { type })
const bytes = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer())
const problem = (file: Blob) => validateImage(file).then(() => 'accepted', (e) => e.problem ?? e)

describe('accepted', () => {
  it.each([
    ['PNG', png(3, 2), 'image/png', 3, 2],
    ['PNG with a palette', pngOf(pngHeader(1, 1, 8, 3), pngChunk('PLTE', [1, 2, 3]), pngChunk('IDAT', [1]), pngChunk('IEND')), 'image/png', 1, 1],
    ['JPEG', JPEG, 'image/jpeg', 6, 4],
    ['WebP, lossy', WEBP.lossy, 'image/webp', 6, 4],
    ['WebP, lossless', WEBP.lossless, 'image/webp', 6, 4],
    ['WebP, extended', WEBP.extended, 'image/webp', 6, 4],
    ['WebP, animated', WEBP.animated, 'image/webp', 6, 4],
    ['GIF', gif(5, 7), 'image/gif', 5, 7],
    ['GIF, animated', gif(5, 7, { frames: 3 }), 'image/gif', 5, 7],
  ])('%s: format, dimensions and the very same bytes', async (_, data, mime, width, height) => {
    const image = await validateImage(fileOf(data, 'foto', mime))
    expect(image).toMatchObject({ mime, width, height, size: data.length, originalName: 'foto' })
    expect(image.blob.type).toBe(mime)
    expect(await bytes(image.blob)).toEqual(data)
  })

  it('SHA-256 of the bytes', async () => {
    // Computed with `sha256sum`, not by the app.
    const image = await validateImage(fileOf(gif(1, 1)))
    expect(image.sha256).toBe('ef04893ff133be6bf59bb26126b0214a07e7ed8e14560e6dc2666e29dfb59734')
  })

  it.each([
    ['a PNG named .jpg', 'foto.jpg', 'image/jpeg'],
    ['no type and no extension', 'foto', ''],
    ['a false type', 'nota.txt', 'text/plain'],
  ])('the bytes decide, not the name or the type: %s', async (_, name, type) => {
    expect(await validateImage(fileOf(png(), name, type))).toMatchObject({ mime: 'image/png', blob: { type: 'image/png' }, originalName: name })
  })

  it.each([1, 3, 6, 8])('a photo is as tall and as wide as it is shown: orientation %i', async (orientation) => {
    const expected = orientation >= 5 ? { width: 4, height: 6 } : { width: 6, height: 4 }
    expect(await validateImage(fileOf(jpegTurned(orientation)))).toMatchObject(expected)
    expect(await validateImage(fileOf(jpegTurned(orientation, true)))).toMatchObject(expected)
  })

  it('what cameras add after the end does not matter', async () => {
    expect(await problem(fileOf(join(JPEG, [1, 2, 3])))).toBe('accepted')
  })

  it('a pasted image has no name; a name is kept without folders', async () => {
    expect((await validateImage(new Blob([png()]))).originalName).toBeNull()
    expect((await validateImage(fileOf(png(), 'C:\\fotos\\praia\n.png'))).originalName).toBe('praia.png')
  })
})

describe('refused, each for its own reason', () => {
  it('empty', async () => expect(await problem(text(''))).toBe('empty'))

  it('larger than the limit, without even reading it', async () => {
    const file = new File([new Uint8Array(IMAGE_MAX_BYTES + 1)], 'a.png')
    file.arrayBuffer = () => Promise.reject(new Error('was read'))
    expect(await problem(file)).toBe('too-large')
  })
  it('exactly at the limit is fine', async () => {
    const data = png()
    const file = new Uint8Array(IMAGE_MAX_BYTES)
    file.set(data)
    expect(await problem(fileOf(file))).toBe('accepted')
  })

  it.each([
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
    '\ufeff<?xml version="1.0"?>\n<!-- x -->\n<svg width="1">',
  ])('SVG, even named .png', async (content) => expect(await problem(text(content))).toBe('svg'))

  it.each([
    ['a page', '<!doctype html><script>alert(1)</script>'],
    ['a PDF', '%PDF-1.7'],
    ['text', 'PNG'],
    ['a BMP', 'BM      '],
    ['another RIFF file', 'RIFF\x04\0\0\0WAVE'],
  ])('not an image, whatever it says it is: %s', async (_, content) => expect(await problem(text(content))).toBe('unsupported'))

  it.each([
    ['PNG', png()],
    ['JPEG', JPEG],
    ['WebP', WEBP.lossy],
    ['animated WebP', WEBP.animated],
    ['GIF', gif(2, 2, { frames: 2 })],
  ])('cut short at any point: %s', async (_, data) => {
    for (let length = 12; length < data.length; length++) expect(await problem(fileOf(data.slice(0, length))), `${length} bytes`).toBe('corrupted')
  })

  it.each([
    ['one changed byte in the pixels of a PNG', png().with(50, 99)],
    ['a PNG without pixels', pngOf(pngHeader(1, 1), pngChunk('IEND'))],
    ['a PNG without a header', pngOf(pngChunk('IDAT', [1]), pngChunk('IEND'))],
    ['a PNG without its palette', pngOf(pngHeader(1, 1, 8, 3), pngChunk('IDAT', [1]), pngChunk('IEND'))],
    ['a PNG of 0 × 5', png(0, 5)],
    ['only the first bytes of a PNG, then a page', join(png().slice(0, 8), [...'<script>alert(1)</script>'].map((c) => c.charCodeAt(0)))],
    ['only the first bytes of a JPEG, then text', join([0xff, 0xd8, 0xff], [1, 2, 3, 4, 5])],
    ['a JPEG without pixels', join([0xff, 0xd8, 0xff, 0xd9])],
    ['a GIF without frames', gif(1, 1, { frames: 0 })],
    ['a GIF with a frame larger than itself', gif(1, 1, { frame: [60_000, 60_000] })],
    ['a WebP that says it is larger than it is', WEBP.contradictory],
    ['a WebP without pixels', WEBP.noPixels],
  ])('damaged or forged: %s', async (_, data) => expect(await problem(fileOf(data as Uint8Array<ArrayBuffer>))).toBe('corrupted'))

  it('dimensions that would exhaust the memory, in a tiny file', async () => {
    expect(await problem(fileOf(png(50_000, 50_000)))).toBe('too-many-pixels')
    expect(await problem(fileOf(png(IMAGE_MAX_SIDE + 1, 1)))).toBe('too-many-pixels')
    expect(await problem(fileOf(gif(60_000, 60_000)))).toBe('too-many-pixels')
    expect(await problem(fileOf(png(10_000, IMAGE_MAX_PIXELS / 10_000)))).toBe('accepted')
    expect(await problem(fileOf(png(10_000, IMAGE_MAX_PIXELS / 10_000 + 1)))).toBe('too-many-pixels')
  })

  it('a file that can no longer be read', async () => {
    const file = fileOf(png())
    file.arrayBuffer = () => Promise.reject(new DOMException('gone', 'NotReadableError'))
    expect(await problem(file)).toBe('unreadable')
  })

  it('with a message for the user', async () => {
    await expect(validateImage(text('x'))).rejects.toThrow('Este arquivo não é uma imagem PNG, JPEG, WebP ou GIF.')
    await expect(validateImage(new File([new Uint8Array(IMAGE_MAX_BYTES + 1)], 'a'))).rejects.toThrow('limite de 10 MB')
  })
})
