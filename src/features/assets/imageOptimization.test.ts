import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import { AssetStorageError } from '@/services/storage/assetsRepository'
import { FakeDrive } from '@/test/fakeDrive'
import { createImageDevice, type ImageDevice } from '@/test/imageHarness'
import { gif, JPEG, jpegTurned, png, pngChunk, pngHeader, pngOf, WEBP } from '@/test/images'
import { sha256Sync } from '@/test/sha256Sync'
import { createBrowserCodec } from './imageCodec'
import { IMAGE_OPTIMIZATION, optimizeImage, planOptimization, type Candidate, type CodecCapabilities, type ImageCodec, type TranscodeRequest } from './imageOptimization'
import { storeImages } from './insertImages'
import { validateImage, type ValidatedImage } from './validateImage'

/**
 * Optimizing new images (docs/ARCHITECTURE.md §11.10). The browser's encoders cannot run here: `fakeCodec` stands
 * for them and writes files that are complete for `validateImage` (signature, structure, dimensions), of the asked
 * format, size and dimensions, so that what is checked is what the app does with real bytes. The real encoders were
 * checked in Chrome and Edge, on real images (docs/ARCHITECTURE.md §11.10).
 */

const le = (n: number, bytes: number) => Array.from({ length: bytes }, (_, i) => Math.floor(n / 256 ** i) & 255)
const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0))
const pad = (bytes: number) => new Uint8Array(Math.max(0, bytes)).fill(0x41)
/** Without spreading megabytes into arrays. */
function concat(...parts: (Uint8Array | readonly number[])[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** A complete file of this format, dimensions and size (give or take a few bytes of headers). */
function imageOf(mime: string, width: number, height: number, bytes = 200): Uint8Array<ArrayBuffer> {
  if (mime === 'image/png') return pngOf(pngHeader(width, height, 8, 6), pngChunk('tEXt', pad(bytes - 100)), png(1, 1).subarray(33))
  if (mime === 'image/webp') {
    const bits = (width - 1) | ((height - 1) << 14)
    const vp8l = [...ascii('VP8L'), ...le(5, 4), 0x2f, ...le(bits >>> 0, 4), 0]
    const n = Math.max(0, bytes - 40)
    const body = concat(ascii('WEBP'), vp8l, ascii('XMP '), le(n, 4), pad(n), n % 2 ? [0] : [])
    return concat(ascii('RIFF'), le(body.length, 4), body)
  }
  // JPEG: the 6 × 4 one, with other dimensions in its frame and a comment for the size.
  const data = Uint8Array.from(JPEG)
  const frame = data.findIndex((b, i) => b === 0xff && data[i + 1] === 0xc0)
  data.set([height >> 8, height & 255, width >> 8, width & 255], frame + 5)
  const comment = Math.max(0, bytes - data.length - 4)
  const parts: (Uint8Array | number[])[] = [data.subarray(0, 2)]
  for (let left = comment; left > 0; left -= 65_000) {
    const n = Math.min(left, 65_000)
    parts.push([0xff, 0xfe, (n + 2) >> 8, (n + 2) & 255], pad(n))
  }
  return concat(...parts, data.subarray(2))
}
const fileOf = (data: Uint8Array<ArrayBuffer>, name = 'foto.jpg') => new File([data], name)
const original = (mime: string, width: number, height: number, bytes = 200, name = 'foto') => validateImage(fileOf(imageOf(mime, width, height, bytes), name))

const ALL: CodecCapabilities = { available: true, webp: true, webpLossless: true, orientation: true }
const SAFARI: CodecCapabilities = { available: true, webp: false, webpLossless: false, orientation: true }

interface FakeOptions {
  caps?: CodecCapabilities
  /** Bytes of each candidate, from what is asked. */
  sizeOf?: (candidate: Candidate, request: TranscodeRequest) => number
  /** The redrawn image has transparent pixels. */
  transparent?: boolean
  transcode?: (source: Blob, request: TranscodeRequest) => Promise<{ blob: Blob; candidate: number } | null>
  measure?: (blob: Blob) => Promise<{ width: number; height: number }>
}
function fakeCodec({ caps = ALL, sizeOf = () => 1000, transparent = false, transcode, measure }: FakeOptions = {}) {
  const codec = {
    capabilities: vi.fn(async () => caps),
    transcode: vi.fn(
      transcode ??
        (async (_source: Blob, request: TranscodeRequest) => {
          for (const [index, candidate] of request.candidates.entries()) {
            if (candidate.opaqueOnly && transparent) continue
            const bytes = imageOf(candidate.mime, request.width, request.height, sizeOf(candidate, request))
            if (bytes.length <= request.maxBytes) return { blob: new Blob([bytes], { type: candidate.mime }), candidate: index }
          }
          return null
        }),
    ),
    measure: vi.fn(measure ?? (async (blob: Blob) => validateImage(blob).then(({ width, height }) => ({ width, height })))),
  }
  return codec satisfies ImageCodec
}
const MB = 1024 * 1024

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}))
afterEach(() => vi.restoreAllMocks())

describe('what the file says about itself', () => {
  it('animation and orientation are read from the bytes', async () => {
    expect(await validateImage(fileOf(gif(2, 2, { frames: 3 })))).toMatchObject({ animated: true })
    expect(await validateImage(fileOf(gif(2, 2)))).toMatchObject({ animated: false })
    expect(await validateImage(fileOf(WEBP.animated))).toMatchObject({ animated: true })
    expect(await validateImage(fileOf(WEBP.lossy))).toMatchObject({ animated: false })
    const apng = pngOf(pngHeader(3, 2), pngChunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]), png(3, 2).subarray(33))
    expect(await validateImage(fileOf(apng))).toMatchObject({ animated: true, width: 3, height: 2 })
    expect(await validateImage(fileOf(png()))).toMatchObject({ animated: false, orientation: 1 })
    expect(await validateImage(fileOf(jpegTurned(6)))).toMatchObject({ orientation: 6, width: 4, height: 6 })
    expect(await validateImage(fileOf(jpegTurned(3, true)))).toMatchObject({ orientation: 3, width: 6, height: 4 })
    expect(await validateImage(fileOf(JPEG))).toMatchObject({ orientation: 1 })
  })
})

describe('the plan', () => {
  it('never larger than 2560 px, never enlarged, the proportions kept', async () => {
    expect(planOptimization(await original('image/jpeg', 6000, 4000), ALL)).toMatchObject({ width: 2560, height: 1707 })
    expect(planOptimization(await original('image/jpeg', 1234, 5000), ALL)).toMatchObject({ width: 632, height: 2560 })
    expect(planOptimization(await original('image/png', 16_000, 2000), ALL)).toMatchObject({ width: 2560, height: 320 })
    expect(planOptimization(await original('image/jpeg', 800, 600), ALL)).toMatchObject({ width: 800, height: 600 })
    expect(planOptimization(await original('image/jpeg', 2560, 1), ALL)).toMatchObject({ width: 2560, height: 1 })
    // Thin images: never a side of 0.
    expect(planOptimization(await original('image/png', 16_000, 1), ALL)).toMatchObject({ width: 2560, height: 1 })
  })

  it('each format, with and without WebP: transparency is never put where it would be lost', async () => {
    const formats = (plan: ReturnType<typeof planOptimization>) => plan?.candidates.map((c) => `${c.mime}${c.lossless ? ' lossless' : ''}${c.quality ? ` ${c.quality}` : ''}${c.opaqueOnly ? ' (opaque)' : ''}`)
    expect(formats(planOptimization(await original('image/jpeg', 800, 600), ALL))).toEqual(['image/webp 0.85'])
    expect(formats(planOptimization(await original('image/png', 800, 600), ALL))).toEqual(['image/webp lossless', 'image/webp 0.9'])
    expect(formats(planOptimization(await original('image/png', 800, 600), { ...ALL, webpLossless: false }))).toEqual(['image/webp 0.9'])
    expect(formats(planOptimization(await original('image/webp', 800, 600), ALL))).toEqual(['image/webp 0.85'])
    // Safari: no WebP.
    expect(formats(planOptimization(await original('image/jpeg', 800, 600), SAFARI))).toEqual(['image/jpeg 0.85'])
    expect(planOptimization(await original('image/png', 800, 600), SAFARI)).toBeNull()
    expect(formats(planOptimization(await original('image/png', 4000, 600), SAFARI))).toEqual(['image/png'])
    expect(formats(planOptimization(await original('image/webp', 800, 600), SAFARI))).toEqual(['image/jpeg 0.85 (opaque)'])
    expect(formats(planOptimization(await original('image/webp', 4000, 600), SAFARI))).toEqual(['image/jpeg 0.85 (opaque)', 'image/png'])
  })

  it('the settings are in one place', async () => {
    const plan = planOptimization(await original('image/jpeg', 6000, 4000, 1000), ALL, { ...IMAGE_OPTIMIZATION, maxSide: 1000, minSaving: 0.5, quality: { ...IMAGE_OPTIMIZATION.quality, photo: 0.7 } })
    expect(plan).toMatchObject({ width: 1000, height: 667, maxBytes: Math.floor((await original('image/jpeg', 6000, 4000, 1000)).size * 0.5), candidates: [{ mime: 'image/webp', quality: 0.7 }] })
  })

  it('kept as they are: GIF, animations, nothing to draw with, a camera rotation the browser ignores', async () => {
    expect(planOptimization(await validateImage(fileOf(gif(3000, 3000))), ALL)).toBeNull()
    expect(planOptimization(await validateImage(fileOf(WEBP.animated)), ALL)).toBeNull()
    expect(planOptimization(await original('image/jpeg', 800, 600), { ...ALL, available: false })).toBeNull()
    const turned = await validateImage(fileOf(jpegTurned(6)))
    expect(planOptimization(turned, { ...ALL, orientation: false })).toBeNull()
    expect(planOptimization(turned, ALL)).toMatchObject({ sourceWidth: 4, sourceHeight: 6, width: 4, height: 6 })
  })
})

describe('optimizing', () => {
  it('a large JPEG: smaller, WebP, 2560 px, and these are its real bytes, dimensions and SHA-256', async () => {
    const photo = await original('image/jpeg', 6000, 4000, 8 * MB, 'praia.jpg')
    const codec = fakeCodec({ sizeOf: () => 900_000 })
    const { image, outcome } = await optimizeImage(photo, { codec })
    expect(outcome).toBe('optimized')
    const bytes = new Uint8Array(await image.blob.arrayBuffer())
    expect(image).toMatchObject({ mime: 'image/webp', width: 2560, height: 1707, size: bytes.length, originalName: 'praia.jpg', animated: false, orientation: 1 })
    expect(image.blob.type).toBe('image/webp')
    expect(image.size).toBeLessThan(photo.size / 5)
    expect(image.sha256).toBe(sha256Sync(bytes))
    // It was decoded once more before the original was let go.
    expect(codec.measure).toHaveBeenCalledTimes(1)
    expect(codec.transcode.mock.calls[0][1]).toMatchObject({ sourceWidth: 6000, sourceHeight: 4000, width: 2560, height: 1707 })
  })

  it('a JPEG that fits becomes WebP at the same size, if that saves at least 10 %', async () => {
    const photo = await original('image/jpeg', 1600, 1200, 500_000)
    const { image } = await optimizeImage(photo, { codec: fakeCodec({ sizeOf: () => 300_000 }) })
    expect(image).toMatchObject({ mime: 'image/webp', width: 1600, height: 1200 })
    const barely = await optimizeImage(photo, { codec: fakeCodec({ sizeOf: () => 460_000 }) })
    expect(barely).toMatchObject({ outcome: 'kept', image: photo })
  })

  it('a PNG: lossless WebP when that is enough, lossy WebP otherwise, with transparency (never JPEG)', async () => {
    const shot = await original('image/png', 1920, 1080, 1_000_000, 'tela.png')
    const lossless = fakeCodec({ transparent: true, sizeOf: (c) => (c.lossless ? 600_000 : 200_000) })
    expect(await optimizeImage(shot, { codec: lossless })).toMatchObject({ outcome: 'optimized', image: { mime: 'image/webp', width: 1920, height: 1080 } })
    expect((await lossless.transcode.mock.results[0].value)?.candidate).toBe(0)
    const lossy = fakeCodec({ transparent: true, sizeOf: (c) => (c.lossless ? 950_000 : 200_000) })
    await optimizeImage(shot, { codec: lossy })
    expect((await lossy.transcode.mock.results[0].value)?.candidate).toBe(1)
    for (const candidate of lossy.transcode.mock.calls[0][1].candidates) expect(candidate.mime).toBe('image/webp')
  })

  it('without WebP (Safari): a transparent WebP becomes PNG, never JPEG; an opaque one becomes JPEG', async () => {
    const sticker = await original('image/webp', 4000, 3000, 3 * MB)
    const transparent = await optimizeImage(sticker, { codec: fakeCodec({ caps: SAFARI, transparent: true, sizeOf: () => MB }) })
    expect(transparent.image).toMatchObject({ mime: 'image/png', width: 2560, height: 1920 })
    const opaque = await optimizeImage(sticker, { codec: fakeCodec({ caps: SAFARI, sizeOf: () => MB }) })
    expect(opaque.image).toMatchObject({ mime: 'image/jpeg', width: 2560, height: 1920 })
  })

  it('without WebP: a JPEG stays JPEG (smaller), a PNG that fits stays as it was', async () => {
    const photo = await original('image/jpeg', 4000, 3000, 6 * MB)
    expect((await optimizeImage(photo, { codec: fakeCodec({ caps: SAFARI, sizeOf: () => 2 * MB }) })).image).toMatchObject({ mime: 'image/jpeg', width: 2560, height: 1920 })
    const shot = await original('image/png', 1200, 800, MB)
    const codec = fakeCodec({ caps: SAFARI })
    expect(await optimizeImage(shot, { codec })).toEqual({ image: shot, outcome: 'kept' })
    expect(codec.transcode).not.toHaveBeenCalled()
  })

  it('a WebP already small: kept, the very same bytes', async () => {
    const small = await original('image/webp', 1200, 800, 90_000)
    const result = await optimizeImage(small, { codec: fakeCodec({ sizeOf: () => 88_000 }) })
    expect(result).toEqual({ image: small, outcome: 'kept' })
  })

  it('larger once converted: the original', async () => {
    const tiny = await original('image/png', 64, 64, 2_000)
    expect(await optimizeImage(tiny, { codec: fakeCodec({ sizeOf: () => 2_500 }) })).toEqual({ image: tiny, outcome: 'kept' })
  })

  it('a smaller image is never enlarged', async () => {
    const photo = await original('image/jpeg', 1024, 768, 400_000)
    const codec = fakeCodec({ sizeOf: () => 100_000 })
    expect((await optimizeImage(photo, { codec })).image).toMatchObject({ width: 1024, height: 768 })
    expect(codec.transcode.mock.calls[0][1]).toMatchObject({ width: 1024, height: 768 })
  })

  it('animated GIF: kept whole, frames and all, without even decoding it', async () => {
    const animation = await validateImage(fileOf(gif(3000, 2000, { frames: 12 }), 'gato.gif'))
    const codec = fakeCodec()
    const result = await optimizeImage(animation, { codec })
    expect(result).toEqual({ image: animation, outcome: 'kept' })
    expect(new Uint8Array(await result.image.blob.arrayBuffer())).toEqual(gif(3000, 2000, { frames: 12 }))
    expect(codec.transcode).not.toHaveBeenCalled()
  })

  describe('anything going wrong leaves the original, still valid', () => {
    const cases: [string, FakeOptions][] = [
      ['createImageBitmap fails', { transcode: () => Promise.reject(new DOMException('The source image could not be decoded.', 'InvalidStateError')) }],
      ['no canvas', { transcode: () => Promise.reject(new Error('no 2D canvas')) }],
      ['out of memory', { transcode: () => Promise.reject(new RangeError('Array buffer allocation failed')) }],
      ['the encoder fails', { transcode: () => Promise.reject(new DOMException('Encoding failed', 'EncodingError')) }],
      ['the worker died or timed out', { transcode: () => Promise.reject(new Error('worker timed out')) }],
      ['the encoder wrote something else than asked', { transcode: async () => ({ blob: new Blob([imageOf('image/png', 2560, 1707, 1000)]), candidate: 0 }) }],
      ['other dimensions than asked', { transcode: async () => ({ blob: new Blob([imageOf('image/webp', 2000, 1707, 1000)]), candidate: 0 }) }],
      ['a file that is not whole', { transcode: async () => ({ blob: new Blob([imageOf('image/webp', 2560, 1707, 1000).subarray(0, 30)]), candidate: 0 }) }],
      ['not an image at all', { transcode: async () => ({ blob: new Blob(['<html>']), candidate: 0 }) }],
      ['well formed but cannot be decoded', { measure: () => Promise.reject(new DOMException('decode', 'EncodingError')) }],
      ['decodes to other dimensions', { measure: async () => ({ width: 1, height: 1 }) }],
      ['larger than said', { transcode: async () => ({ blob: new Blob([imageOf('image/webp', 2560, 1707, 7 * MB)]), candidate: 0 }) }],
      ['the capabilities cannot be known', { caps: undefined, transcode: undefined, measure: undefined }],
    ]
    it.each(cases)('%s', async (_, options) => {
      const photo = await original('image/jpeg', 6000, 4000, 6 * MB)
      const codec = fakeCodec(options)
      if (_ === 'the capabilities cannot be known') codec.capabilities.mockRejectedValue(new Error('worker failed'))
      const result = await optimizeImage(photo, { codec })
      expect(result).toEqual({ image: photo, outcome: 'failed' })
      expect(console.warn).toHaveBeenCalled()
    })
  })

  it('in Node (no createImageBitmap): the original, without a warning', async () => {
    const photo = await original('image/jpeg', 6000, 4000, MB)
    expect(await optimizeImage(photo)).toEqual({ image: photo, outcome: 'kept' })
    expect(console.warn).not.toHaveBeenCalled()
  })
})

describe('the worker', () => {
  class SilentWorker {
    static last: SilentWorker
    onmessage: ((event: { data: unknown }) => void) | null = null
    onerror: ((event: { message: string; preventDefault(): void }) => void) | null = null
    onmessageerror: (() => void) | null = null
    terminated = false
    posted: unknown[] = []
    constructor() {
      SilentWorker.last = this
    }
    postMessage(message: unknown) {
      this.posted.push(message)
    }
    terminate() {
      this.terminated = true
    }
    answer(value: unknown) {
      const { id } = this.posted.at(-1) as { id: number }
      this.onmessage?.({ data: { id, ok: true, value } })
    }
  }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('Worker', SilentWorker)
    vi.stubGlobal('OffscreenCanvas', class {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('does not answer in time: stopped, and the image is kept as it was', async () => {
    const codec = createBrowserCodec(1000)
    const caps = codec.capabilities()
    SilentWorker.last.answer(ALL)
    expect(await caps).toEqual(ALL)
    const photo = await original('image/jpeg', 6000, 4000, MB)
    const result = optimizeImage(photo, { codec })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await result).toEqual({ image: photo, outcome: 'failed' })
    expect(SilentWorker.last.terminated).toBe(true)
  })

  it('dies (out of memory): stopped, the image kept, and the next one gets a new worker', async () => {
    const codec = createBrowserCodec(60_000)
    const caps = codec.capabilities()
    const first = SilentWorker.last
    first.answer(ALL)
    await caps
    const photo = await original('image/jpeg', 6000, 4000, MB)
    const result = optimizeImage(photo, { codec })
    await vi.advanceTimersByTimeAsync(0)
    first.onerror?.({ message: 'Out of memory', preventDefault() {} })
    expect(await result).toEqual({ image: photo, outcome: 'failed' })
    expect(first.terminated).toBe(true)
    void codec.transcode(new Blob(), {} as TranscodeRequest).catch(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(SilentWorker.last).not.toBe(first)
  })

  it('cannot start: images are redrawn on the page instead', async () => {
    const codec = createBrowserCodec(60_000)
    const caps = codec.capabilities()
    SilentWorker.last.onerror?.({ message: 'blocked', preventDefault() {} })
    // On the page, here: no createImageBitmap, so nothing can be done.
    expect(await caps).toMatchObject({ available: false })
  })

  it('stopped once idle', async () => {
    const codec = createBrowserCodec(60_000)
    const caps = codec.capabilities()
    SilentWorker.last.answer(ALL)
    await caps
    expect(SilentWorker.last.terminated).toBe(false)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(SilentWorker.last.terminated).toBe(true)
  })
})

describe('storing', () => {
  let drive: FakeDrive
  let device: ImageDevice
  beforeEach(async () => {
    drive = new FakeDrive()
    device = await createImageDevice(drive, drive.addUser('alice'))
    await device.prepareFolder()
  })
  afterEach(() => device.close())
  const optimize = (codec: ImageCodec) => (image: ValidatedImage) => optimizeImage(image, { codec })

  it('what is stored is the optimized version, and its SHA-256 is that of the stored bytes', async () => {
    const { assets } = await storeImages([fileOf(imageOf('image/jpeg', 6000, 4000, 4 * MB), 'praia.jpg')], {
      repository: device.assets,
      optimize: optimize(fakeCodec({ sizeOf: () => 700_000 })),
    })
    const [asset] = assets
    expect(asset).toMatchObject({ mime: 'image/webp', width: 2560, height: 1707, originalName: 'praia.jpg' })
    const stored = new Uint8Array(await (await device.assets.getBlob(asset.id))!.arrayBuffer())
    expect(stored.length).toBe(asset.size)
    expect(sha256Sync(stored)).toBe(asset.sha256)
    expect(await device.assets.check(asset.id)).toBe('ok')
    expect(await device.db.assetBlobs.count()).toBe(1)
  })

  it('the same image again is the same asset; one already stored as it was is reused without redrawing it', async () => {
    const codec = fakeCodec({ sizeOf: () => 700_000 })
    const photo = () => fileOf(imageOf('image/jpeg', 6000, 4000, 4 * MB), 'praia.jpg')
    const first = await storeImages([photo()], { repository: device.assets, optimize: optimize(codec) })
    const again = await storeImages([photo(), photo()], { repository: device.assets, optimize: optimize(codec) })
    expect(again.assets.map((a) => a.id)).toEqual([first.assets[0].id, first.assets[0].id])
    expect(await device.db.assets.count()).toBe(1)

    // Stored before optimization existed: its own bytes are found, and it is not decoded.
    const old = await device.assets.create(await validateImage(fileOf(imageOf('image/png', 3000, 3000, 2 * MB))))
    codec.transcode.mockClear()
    const reused = await storeImages([fileOf(imageOf('image/png', 3000, 3000, 2 * MB))], { repository: device.assets, optimize: optimize(codec) })
    expect(reused.assets[0].id).toBe(old.id)
    expect(codec.transcode).not.toHaveBeenCalled()
  })

  it('several images: one that cannot be optimized is stored as it was, an invalid one refused, the others optimized', async () => {
    let call = 0
    const codec = fakeCodec({
      transcode: async (_source, request) => {
        if (++call === 2) throw new RangeError('out of memory')
        return { blob: new Blob([imageOf('image/webp', request.width, request.height, 500_000)]), candidate: 0 }
      },
    })
    const files = [
      fileOf(imageOf('image/jpeg', 4000, 3000, 3 * MB), 'a.jpg'),
      fileOf(imageOf('image/jpeg', 5000, 3000, 3 * MB), 'b.jpg'),
      fileOf(imageOf('image/jpeg', 4000, 3000, 3 * MB).subarray(0, 1000), 'quebrada.jpg'),
      fileOf(imageOf('image/png', 3000, 2000, 2 * MB), 'c.png'),
    ]
    const { assets, refused } = await storeImages(files, { repository: device.assets, optimize: optimize(codec) })
    expect(assets.map((a) => [a.originalName, a.mime, a.width])).toEqual([
      ['a.jpg', 'image/webp', 2560],
      ['b.jpg', 'image/jpeg', 5000],
      ['c.png', 'image/webp', 2560],
    ])
    expect(refused).toEqual([{ name: 'quebrada.jpg', message: 'A imagem está incompleta ou danificada.' }])
  })

  it('no room left: the optimized image is refused with the usual message, and nothing is kept', async () => {
    const repository = { create: vi.fn().mockRejectedValue(new AssetStorageError('quota', new Error('QuotaExceededError'))), findSame: vi.fn() }
    const { assets, refused } = await storeImages([fileOf(imageOf('image/jpeg', 4000, 3000, 3 * MB), 'a.jpg')], {
      repository,
      optimize: optimize(fakeCodec({ sizeOf: () => 500_000 })),
    })
    expect(assets).toEqual([])
    expect(refused[0].message).toBe('Não há espaço neste dispositivo para guardar a imagem.')
    expect(repository.create.mock.calls[0][0]).toMatchObject({ mime: 'image/webp' })
  })

  it('another note opened while optimizing: nothing stored, and counted as left out', async () => {
    let switched = false
    const codec = fakeCodec({ sizeOf: () => 500_000 })
    codec.transcode.mockImplementation(async (_source, request) => {
      switched = true
      return { blob: new Blob([imageOf('image/webp', request.width, request.height, 500_000)]), candidate: 0 }
    })
    const files = [fileOf(imageOf('image/jpeg', 4000, 3000, 3 * MB), 'a.jpg'), fileOf(imageOf('image/jpeg', 4000, 3000, 2 * MB), 'b.jpg')]
    const result = await storeImages(files, { repository: device.assets, optimize: optimize(codec), cancelled: () => switched })
    expect(result).toEqual({ assets: [], refused: [], cancelled: 2 })
    expect(await device.db.assets.count()).toBe(0)
  })

  it('the sync sends the optimized bytes, and Drive confirms their SHA-256', async () => {
    const { assets } = await storeImages([fileOf(imageOf('image/jpeg', 6000, 4000, 4 * MB), 'praia.jpg')], {
      repository: device.assets,
      optimize: optimize(fakeCodec({ sizeOf: () => 700_000 })),
    })
    await device.noteWith(assets[0].id)
    expect(await device.syncImages()).toMatchObject({ status: 'ok', uploaded: 1, failed: 0 })
    const [file] = drive.assetFiles('alice')
    expect(file.sha256Checksum).toBe(assets[0].sha256)
    expect(Number(file.size)).toBe(assets[0].size)
    expect(file.mimeType).toBe('image/webp')
    expect(await device.record(assets[0].id)).toMatchObject({ status: 'synced' })
  })

  it('offline: optimized and stored all the same, sent later', async () => {
    const { assets } = await storeImages([fileOf(imageOf('image/png', 3000, 2000, 2 * MB), 'tela.png')], {
      repository: device.assets,
      optimize: optimize(fakeCodec({ sizeOf: () => 400_000 })),
    })
    await device.noteWith(assets[0].id)
    drive.failNext('generateIds', new DriveApiError('network', 0, 'offline'))
    expect(await device.syncImages()).toMatchObject({ status: 'offline' })
    await device.expireImageBackoff()
    expect(await device.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
  })
})
