import type { CodecCapabilities, OutputMime, TranscodeRequest } from './imageOptimization'

/**
 * Decoding, redrawing and encoding with the browser's own APIs: `createImageBitmap` and a 2D canvas
 * (`OffscreenCanvas` in the worker, `<canvas>` otherwise). No compression code of our own: the browser's encoders
 * do it. Everything allocated (bitmaps, canvases) is released before returning, success or not.
 */

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement
type Context2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

/** A 6 × 4 JPEG written by Chrome, marked "turned 90°" (EXIF orientation 6): decoded as 4 × 6 by a browser that applies it. */
const ROTATED_JPEG =
  '/9j/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAEAAYDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAXEAADAQAAAAAAAAAAAAAAAAAAAQIR/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAWEQEBAQAAAAAAAAAAAAAAAAABABH/2gAMAwEAAhEDEQA/AIZlSsSwABlV1roAYX//2Q=='

function canvasOf(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height)
  return Object.assign(document.createElement('canvas'), { width, height })
}

function contextOf(canvas: AnyCanvas): Context2D {
  const context = canvas.getContext('2d') as Context2D | null
  if (!context) throw new Error('no 2D canvas')
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  return context
}

/** Lets the memory of a canvas go now (browsers keep it until collected otherwise; Safari counts it against a limit). */
function release(canvas: AnyCanvas) {
  canvas.width = 0
  canvas.height = 0
}

function encode(canvas: AnyCanvas, type: OutputMime, quality?: number): Promise<Blob> {
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type, quality })
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error(`could not encode ${type}`))), type, quality))
}

/** As shown: with the camera's rotation applied. */
async function decode(source: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(source, { imageOrientation: 'from-image' })
  } catch (error) {
    // Engines that do not know the option (where it is the default anyway).
    if (error instanceof TypeError) return createImageBitmap(source)
    throw error
  }
}

/** Halving first, then the last step: much sharper than one big reduction. */
function drawScaled(image: ImageBitmap, width: number, height: number): AnyCanvas {
  let source: CanvasImageSource = image
  let current: AnyCanvas | null = null
  let [w, h] = [image.width, image.height]
  while (w > width * 2 || h > height * 2) {
    ;[w, h] = [Math.max(Math.round(w / 2), width), Math.max(Math.round(h / 2), height)]
    const step = canvasOf(w, h)
    contextOf(step).drawImage(source, 0, 0, w, h)
    if (current) release(current)
    current = step
    source = step
  }
  const canvas = canvasOf(width, height)
  contextOf(canvas).drawImage(source, 0, 0, width, height)
  if (current) release(current)
  return canvas
}

/** No pixel at all is transparent. Read in bands, so that a large image is never copied whole. */
function isOpaque(canvas: AnyCanvas): boolean {
  const context = contextOf(canvas)
  const band = Math.max(1, Math.floor(1_000_000 / canvas.width))
  for (let y = 0; y < canvas.height; y += band) {
    const { data } = context.getImageData(0, y, canvas.width, Math.min(band, canvas.height - y))
    for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false
  }
  return true
}

/** Lossless WebP is a `VP8L` image; lossy is `VP8 ` (with `ALPH` for transparency). */
async function isLosslessWebp(blob: Blob): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer())
  return String.fromCharCode(...head).includes('VP8L')
}

export async function transcode(source: Blob, request: TranscodeRequest): Promise<{ blob: Blob; candidate: number } | null> {
  const image = await decode(source)
  let canvas: AnyCanvas | null = null
  try {
    // Anything else (an orientation not applied, a format read differently) and the result could not be trusted.
    if (image.width !== request.sourceWidth || image.height !== request.sourceHeight) {
      throw new Error(`decoded as ${image.width}×${image.height}, expected ${request.sourceWidth}×${request.sourceHeight}`)
    }
    canvas = drawScaled(image, request.width, request.height)
    image.close()
    let opaque: boolean | undefined
    for (const [index, candidate] of request.candidates.entries()) {
      if (candidate.opaqueOnly && !(opaque ??= isOpaque(canvas))) continue
      const blob = await encode(canvas, candidate.mime, candidate.lossless ? 1 : candidate.quality)
      // Browsers write PNG when they cannot write what was asked.
      if (blob.type !== candidate.mime) continue
      if (candidate.lossless && !(await isLosslessWebp(blob))) continue
      if (blob.size <= request.maxBytes) return { blob, candidate: index }
    }
    return null
  } finally {
    image.close()
    if (canvas) release(canvas)
  }
}

export async function measure(blob: Blob): Promise<{ width: number; height: number }> {
  const image = await decode(blob)
  try {
    return { width: image.width, height: image.height }
  } finally {
    image.close()
  }
}

export async function detectCapabilities(): Promise<CodecCapabilities> {
  const none: CodecCapabilities = { available: false, webp: false, webpLossless: false, orientation: false }
  if (typeof createImageBitmap !== 'function') return none
  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') return none
  const probe = canvasOf(2, 2)
  try {
    const context = contextOf(probe)
    context.fillStyle = '#4080c0'
    context.fillRect(0, 0, 2, 2)
    const webp = (await encode(probe, 'image/webp', 0.8)).type === 'image/webp'
    const webpLossless = webp && (await isLosslessWebp(await encode(probe, 'image/webp', 1)))
    const bytes = Uint8Array.from(atob(ROTATED_JPEG), (c) => c.charCodeAt(0))
    const rotated = await measure(new Blob([bytes], { type: 'image/jpeg' })).catch(() => null)
    return { available: true, webp, webpLossless, orientation: rotated?.width === 4 && rotated.height === 6 }
  } catch {
    return none
  } finally {
    release(probe)
  }
}
