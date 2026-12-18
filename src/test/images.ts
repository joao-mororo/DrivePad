/** Small image files for the tests. The JPEG and the WebP pixels (6 × 4) came out of a browser; the rest is put together here. */

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0))
export const join = (...parts: (Uint8Array | readonly number[])[]): Uint8Array<ArrayBuffer> => Uint8Array.from(parts.flatMap((p) => [...p]))
const be32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
const le = (n: number, bytes: number) => Array.from({ length: bytes }, (_, i) => Math.floor(n / 256 ** i) & 255)

/** Bit by bit, on purpose: not the same code as the one being tested. */
function crc(data: Uint8Array) {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
  }
  return ~value >>> 0
}
/** A zlib stream that does not compress. */
function stored(data: Uint8Array) {
  let a = 1
  let b = 0
  for (const byte of data) b = (b + (a = (a + byte) % 65521)) % 65521
  return join([0x78, 1, 1], le(data.length, 2), le(~data.length & 0xffff, 2), data, be32(((b << 16) | a) >>> 0))
}

export const pngChunk = (type: string, data: Uint8Array | readonly number[] = []) => {
  const body = join(ascii(type), data)
  return join(be32(data.length), body, be32(crc(body)))
}
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]
export const pngHeader = (width: number, height: number, depth = 8, color = 2) => pngChunk('IHDR', [...be32(width), ...be32(height), depth, color, 0, 0, 0])
export const pngOf = (...chunks: Uint8Array[]) => join(PNG_SIGNATURE, ...chunks)
/** `shade` makes different images of the same size. The pixels are only really there for small ones. */
export function png(width = 3, height = 2, shade = 0) {
  const real = width * height <= 10_000
  const pixels = new Uint8Array(real ? height * (1 + width * 3) : 1).fill(shade)
  if (real) for (let y = 0; y < height; y++) pixels[y * (1 + width * 3)] = 0
  return pngOf(pngHeader(width, height), pngChunk('IDAT', stored(pixels)), pngChunk('IEND'))
}

export const JPEG = fromBase64('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCAAEAAYDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAH/xAAXEAEBAQEAAAAAAAAAAAAAAAABAAIR/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABcRAQEBAQAAAAAAAAAAAAAAAAEAESH/2gAMAwEAAhEDEQA/AIBk4SSGqus8A4X/2Q==')
/** The same JPEG with the orientation a phone records. */
export function jpegTurned(orientation: number, little = false) {
  const u16 = (n: number) => (little ? le(n, 2) : [n >> 8, n & 255])
  const u32 = (n: number) => (little ? le(n, 4) : be32(n))
  const tiff = [...ascii(little ? 'II' : 'MM'), ...u16(42), ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), ...u16(0), ...u32(0)]
  return join([0xff, 0xd8, 0xff, 0xe1, 0, tiff.length + 8], ascii('Exif'), [0, 0], tiff, JPEG.subarray(2))
}

const chunk = (type: string, data: Uint8Array | readonly number[]) => join(ascii(type), le(data.length, 4), data, data.length % 2 ? [0] : [])
const riff = (...chunks: Uint8Array[]) => {
  const body = join(ascii('WEBP'), ...chunks)
  return join(ascii('RIFF'), le(body.length, 4), body)
}
const LOSSY = chunk('VP8 ', fromBase64('sAEAnQEqBgAEAAQAaCWwAnS6AABdAAD6UMz7taf8JyPlLv8f1yX4KiMVU8nAAA=='))
const LOSSLESS = chunk('VP8L', fromBase64('LwXAAAAPMGafyfwZ8/xHC47zE9H/YA=='))
const extended = (width: number, height: number, flags = 0) => chunk('VP8X', [flags, 0, 0, 0, ...le(width - 1, 3), ...le(height - 1, 3)])
export const WEBP = {
  lossy: riff(LOSSY),
  lossless: riff(LOSSLESS),
  extended: riff(extended(6, 4), LOSSY),
  animated: riff(
    extended(6, 4, 2),
    chunk('ANIM', [0, 0, 0, 0, 0, 0]),
    ...[0, 1].map(() => chunk('ANMF', join(le(0, 3), le(0, 3), le(5, 3), le(3, 3), le(100, 3), [0], LOSSY))),
  ),
  /** Says it is much larger than the pixels it has. */
  contradictory: riff(extended(600, 400), LOSSY),
  noPixels: riff(extended(6, 4)),
}

const GIF_FRAME = (width: number, height: number) => [0x2c, 0, 0, 0, 0, ...le(width, 2), ...le(height, 2), 0, 2, 2, 0x44, 1, 0]
export const gif = (width = 1, height = 1, { frames = 1, frame = [width, height], end = true } = {}) =>
  join(ascii('GIF89a'), le(width, 2), le(height, 2), [0x80, 0, 0, 255, 0, 0, 255, 255, 255], [0x21, 0xf9, 4, 0, 10, 0, 0, 0], ...Array.from({ length: frames }, () => GIF_FRAME(frame[0], frame[1])), end ? [0x3b] : [])

export const fileOf = (data: Uint8Array<ArrayBuffer>, name = 'imagem', type = '') => new File([data], name, { type })
