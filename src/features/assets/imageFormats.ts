import type { ImageMime } from '@/types/asset'

/**
 * Reads the structure of image files straight from their bytes, without
 * decoding a single pixel: the dimensions are known, and can be refused,
 * before anything is allocated for them.
 */
export interface ImageStructure {
  mime: ImageMime
  /** As shown, i.e. after the rotation recorded by the camera. */
  width: number
  height: number
  /** More than one frame (GIF), or the format's animation marks (APNG, animated WebP): never redrawn on a canvas. */
  animated: boolean
  /** EXIF orientation of a JPEG, 1 to 8 (1: as stored). 1 for the other formats. */
  orientation: number
}

/** The bytes are not a complete file of the format they begin as. */
export class MalformedImage extends Error {}

const malformed = (why: string): never => {
  throw new MalformedImage(why)
}

/** Reading past the end means the file was cut short. */
class Bytes {
  readonly length: number
  readonly data: Uint8Array
  private readonly view: DataView
  constructor(data: Uint8Array) {
    this.data = data
    this.length = data.length
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  }
  need(at: number, count: number) {
    if (at + count > this.length) malformed('cut short')
  }
  u8(at: number) {
    this.need(at, 1)
    return this.view.getUint8(at)
  }
  u16(at: number, little = false) {
    this.need(at, 2)
    return this.view.getUint16(at, little)
  }
  u24le(at: number) {
    return this.u16(at, true) | (this.u8(at + 2) << 16)
  }
  u32(at: number, little = false) {
    this.need(at, 4)
    return this.view.getUint32(at, little)
  }
  is(at: number, ascii: string) {
    if (at + ascii.length > this.length) return false
    for (let i = 0; i < ascii.length; i++) if (this.data[at + i] !== ascii.charCodeAt(i)) return false
    return true
  }
  text(at: number, count: number) {
    this.need(at, count)
    return String.fromCharCode(...this.data.subarray(at, at + count))
  }
}

/** Null when the first bytes are of none of the accepted formats. */
export function detectFormat(data: Uint8Array): ImageMime | null {
  const bytes = new Bytes(data)
  if (bytes.is(0, '\x89PNG\r\n\x1a\n')) return 'image/png'
  if (bytes.is(0, '\xff\xd8\xff')) return 'image/jpeg'
  if (bytes.is(0, 'RIFF') && bytes.is(8, 'WEBP')) return 'image/webp'
  if (bytes.is(0, 'GIF87a') || bytes.is(0, 'GIF89a')) return 'image/gif'
  return null
}

/** Throws MalformedImage. */
export function readStructure(data: Uint8Array, mime: ImageMime): ImageStructure {
  const size = READERS[mime](new Bytes(data))
  if (size.width < 1 || size.height < 1) malformed('no dimensions')
  return { mime, width: size.width, height: size.height, animated: size.animated ?? false, orientation: size.orientation ?? 1 }
}

interface Size {
  width: number
  height: number
  animated?: boolean
  orientation?: number
}

// ---------------- PNG ----------------

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c
})

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Bit depths allowed for each color type. */
const PNG_DEPTHS: Readonly<Record<number, readonly number[]>> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }

function readPng(bytes: Bytes): Size {
  let size: Size | null = null
  let colorType = 0
  let palette = false
  let pixels = false
  let animated = false
  for (let at = 8; ; ) {
    const length = bytes.u32(at)
    const type = bytes.text(at + 4, 4)
    const body = at + 8
    bytes.need(body, length + 4)
    // Chunks in lower case are optional: browsers ignore damage in them too.
    const critical = /^[A-Z]/.test(type)
    if (critical && crc32(bytes.data.subarray(at + 4, body + length)) !== bytes.u32(body + length)) malformed('wrong checksum')
    if (!size) {
      if (type !== 'IHDR' || length !== 13) malformed('no header')
      colorType = bytes.u8(body + 9)
      if (!PNG_DEPTHS[colorType]?.includes(bytes.u8(body + 8))) malformed('impossible color')
      size = { width: bytes.u32(body), height: bytes.u32(body + 4) }
    } else if (type === 'PLTE') palette = true
    else if (type === 'acTL') animated = true
    else if (type === 'IDAT') pixels ||= length > 0
    else if (type === 'IEND') {
      if (!pixels || (colorType === 3 && !palette)) malformed('no pixels')
      return { ...size, animated }
    }
    at = body + length + 4
  }
}

// ---------------- JPEG ----------------

/** Baseline, extended and progressive: the ones browsers show. */
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2])
const JPEG_OTHER_FRAMES = new Set([0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
const standsAlone = (marker: number) => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)

function readJpeg(bytes: Bytes): Size {
  let size: Size | null = null
  let orientation = 1
  let pixels = false
  for (let at = 2; ; ) {
    if (bytes.u8(at) !== 0xff) malformed('no marker')
    while (bytes.u8(at) === 0xff) at++ // any number of them may come before a marker
    const marker = bytes.u8(at++)
    if (marker === 0xd9) {
      if (!size || !pixels) return malformed('no pixels')
      const sideways = orientation >= 5 && orientation <= 8
      return sideways ? { width: size.height, height: size.width, orientation } : { ...size, orientation }
    }
    if (standsAlone(marker)) continue
    if (marker === 0 || marker === 0xd8) malformed('unexpected marker')
    const length = bytes.u16(at)
    if (length < 2) malformed('wrong length')
    bytes.need(at, length)
    if (JPEG_OTHER_FRAMES.has(marker)) malformed('a kind of JPEG that browsers do not show')
    if (JPEG_FRAMES.has(marker)) {
      if (size || length < 8) malformed('wrong frame')
      size = { height: bytes.u16(at + 3), width: bytes.u16(at + 5) }
    } else if (marker === 0xe1 && bytes.is(at + 2, 'Exif\0\0')) {
      if (orientation === 1) orientation = orientationOf(new Bytes(bytes.data.subarray(at + 8, at + length)))
    }
    at += length
    if (marker === 0xda) {
      if (!size) malformed('pixels before the frame')
      pixels = true
      // Compressed pixels, up to the next real marker (after FF, a 00 is data).
      for (;;) {
        at = bytes.data.indexOf(0xff, at)
        if (at === -1) malformed('cut short')
        const next = bytes.u8(at + 1)
        if (next !== 0 && !standsAlone(next)) break
        at += 2
      }
    }
  }
}

/** The EXIF orientation, 1 to 8; 5 to 8 show the image turned 90°. Damaged metadata is ignored, as browsers do. */
function orientationOf(tiff: Bytes): number {
  try {
    const little = tiff.is(0, 'II')
    if (!little && !tiff.is(0, 'MM')) return 1
    const directory = tiff.u32(4, little)
    const count = tiff.u16(directory, little)
    for (let i = 0; i < count; i++) {
      const entry = directory + 2 + i * 12
      if (tiff.u16(entry, little) !== 0x0112) continue
      const orientation = tiff.u16(entry + 8, little)
      return orientation >= 1 && orientation <= 8 ? orientation : 1
    }
  } catch (error) {
    if (!(error instanceof MalformedImage)) throw error
  }
  return 1
}

// ---------------- GIF ----------------

function readGif(bytes: Bytes): Size {
  const size = { width: bytes.u16(6, true), height: bytes.u16(8, true) }
  const colorTable = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)
  let at = 13 + colorTable(bytes.u8(10))
  const skipBlocks = () => {
    for (let length = bytes.u8(at); ; length = bytes.u8(at)) {
      at += length + 1
      if (length === 0) return
    }
  }
  let frames = 0
  for (;;) {
    const kind = bytes.u8(at++)
    if (kind === 0x3b) return frames ? { ...size, animated: frames > 1 } : malformed('no pixels')
    if (kind === 0x21) {
      at++
      skipBlocks()
    } else if (kind === 0x2c) {
      // A frame larger than the image would make the browser allocate more than what is checked here.
      const right = bytes.u16(at, true) + bytes.u16(at + 4, true)
      const bottom = bytes.u16(at + 2, true) + bytes.u16(at + 6, true)
      if (right > size.width || bottom > size.height) malformed('frame outside the image')
      at += 9 + colorTable(bytes.u8(at + 8)) + 1
      skipBlocks()
      frames++
    } else malformed('unknown block')
  }
}

// ---------------- WebP ----------------

function readWebp(bytes: Bytes): Size {
  const end = 8 + bytes.u32(4, true)
  if (end > bytes.length) malformed('cut short')
  let canvas: Size | null = null
  let first: Size | null = null
  let animated = false
  for (let at = 12; at + 8 <= end; ) {
    const type = bytes.text(at, 4)
    const length = bytes.u32(at + 4, true)
    const body = at + 8
    if (body + length > end) malformed('cut short')
    if (type === 'VP8X') {
      canvas = { width: bytes.u24le(body + 4) + 1, height: bytes.u24le(body + 7) + 1 }
      animated ||= (bytes.u8(body) & 0x02) !== 0
    } else if (type === 'ANMF') {
      animated = true
      const right = bytes.u24le(body) * 2 + bytes.u24le(body + 6) + 1
      const bottom = bytes.u24le(body + 3) * 2 + bytes.u24le(body + 9) + 1
      if (!canvas || right > canvas.width || bottom > canvas.height) malformed('frame outside the image')
      first ??= canvas
    } else if (!first && type === 'VP8 ') {
      if (bytes.u8(body) & 1 || !bytes.is(body + 3, '\x9d\x01\x2a')) malformed('wrong frame')
      first = { width: bytes.u16(body + 6, true) & 0x3fff, height: bytes.u16(body + 8, true) & 0x3fff }
    } else if (!first && type === 'VP8L') {
      if (bytes.u8(body) !== 0x2f) malformed('wrong frame')
      const bits = bytes.u32(body + 1, true)
      first = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    at = body + length + (length & 1)
  }
  if (!first) return malformed('no pixels')
  if (canvas && (canvas.width !== first.width || canvas.height !== first.height)) malformed('contradictory dimensions')
  return { ...first, animated }
}

const READERS: Readonly<Record<ImageMime, (bytes: Bytes) => Size>> = {
  'image/png': readPng,
  'image/jpeg': readJpeg,
  'image/gif': readGif,
  'image/webp': readWebp,
}
