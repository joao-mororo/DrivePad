import type { ImageMime } from '@/types/asset'
import { validateImage, type ValidatedImage } from './validateImage'

/**
 * Automatic optimization of new images (docs/ARCHITECTURE.md §11.10). Every setting is here.
 *
 * An image is redrawn smaller, and/or in a format that takes less room, only when that is clearly worth it; otherwise
 * the original is stored, exactly as it was. The new bytes are checked as thoroughly as any file the user picks, and
 * decoded once more, before they replace the original. Any failure (no canvas, no memory, an encoder that gives
 * something else) leaves the original: optimizing can never cost the user an image.
 */
export interface OptimizationSettings {
  readonly maxSide: number
  readonly minSaving: number
  readonly quality: { readonly photo: number; readonly graphic: number; readonly jpeg: number }
  readonly timeoutMs: number
}

export const IMAGE_OPTIMIZATION: OptimizationSettings = {
  /** Longest side kept. Smaller images are never enlarged. */
  maxSide: 2560,
  /** The optimized version replaces the original only if it is at least this much smaller (0.1: 10 %). */
  minSaving: 0.1,
  quality: {
    /** WebP from photos (JPEG, lossy WebP). */
    photo: 0.85,
    /** Lossy WebP from PNG, when lossless WebP does not help: screenshots and graphics have sharp edges and text. */
    graphic: 0.9,
    /** JPEG, only where the browser cannot write WebP (Safari). */
    jpeg: 0.85,
  },
  /** One image, whatever its size. Beyond this, the original is kept. */
  timeoutMs: 60_000,
}

export type OutputMime = Exclude<ImageMime, 'image/gif'>

/** One way to write the redrawn image, tried in order; the first one small enough is kept. */
export interface Candidate {
  mime: OutputMime
  /** 0 to 1, for lossy formats. */
  quality?: number
  /** Lossless WebP (asked as quality 1; kept only if the encoder really wrote lossless). */
  lossless?: boolean
  /** Only for images with no transparent pixel (JPEG has no transparency). */
  opaqueOnly?: boolean
}

/** What this browser can do. Anything missing: the original is kept. */
export interface CodecCapabilities {
  /** Can decode and redraw at all (createImageBitmap and a 2D canvas). */
  available: boolean
  /** The canvas writes WebP (Safari writes PNG instead). */
  webp: boolean
  /** Asking WebP at quality 1 gives lossless WebP (Chromium). */
  webpLossless: boolean
  /** Decoding applies the EXIF orientation of JPEGs. */
  orientation: boolean
}

export interface TranscodeRequest {
  /** As shown (after EXIF orientation): the decoded image must have these, or nothing is done. */
  sourceWidth: number
  sourceHeight: number
  width: number
  height: number
  candidates: Candidate[]
  /** The first candidate at most this large is returned. */
  maxBytes: number
}

/** Decoding and drawing, in a worker where possible (imageCodec.ts). */
export interface ImageCodec {
  capabilities(): Promise<CodecCapabilities>
  /** The first candidate that fits, null when none does. Throws on any failure. */
  transcode(source: Blob, request: TranscodeRequest): Promise<{ blob: Blob; candidate: number } | null>
  /** Decodes the image: its dimensions. Throws if it cannot be decoded. */
  measure(blob: Blob): Promise<{ width: number; height: number }>
}

/** The plan for one image, or null: kept as it is. */
export function planOptimization(image: ValidatedImage, caps: CodecCapabilities, settings: OptimizationSettings = IMAGE_OPTIMIZATION): TranscodeRequest | null {
  if (!caps.available) return null
  // A canvas holds one frame: animations are kept whole.
  if (image.mime === 'image/gif' || image.animated) return null
  // A browser that would draw a phone photo sideways or upside down.
  if (image.orientation !== 1 && !caps.orientation) return null
  const scale = Math.min(1, settings.maxSide / Math.max(image.width, image.height))
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  const resized = scale < 1
  const { quality } = settings
  let candidates: Candidate[]
  if (caps.webp) {
    if (image.mime === 'image/png') {
      candidates = [...(caps.webpLossless ? [{ mime: 'image/webp', lossless: true } as const] : []), { mime: 'image/webp', quality: quality.graphic }]
    } else candidates = [{ mime: 'image/webp', quality: quality.photo }]
  } else if (image.mime === 'image/jpeg') {
    candidates = [{ mime: 'image/jpeg', quality: quality.jpeg }]
  } else if (image.mime === 'image/webp') {
    // Written back as WebP is impossible here: JPEG if nothing is transparent, else PNG when it is smaller now.
    candidates = [{ mime: 'image/jpeg', quality: quality.jpeg, opaqueOnly: true }, ...(resized ? [{ mime: 'image/png' } as const] : [])]
  } else {
    // PNG without WebP: never JPEG (text and edges), only a smaller PNG.
    candidates = resized ? [{ mime: 'image/png' }] : []
  }
  if (candidates.length === 0) return null
  return { sourceWidth: image.width, sourceHeight: image.height, width, height, candidates, maxBytes: Math.floor(image.size * (1 - settings.minSaving)) }
}

export type OptimizationOutcome = 'optimized' | 'kept' | 'failed'

export interface Optimized {
  image: ValidatedImage
  outcome: OptimizationOutcome
}

let defaultCodec: Promise<ImageCodec> | null = null
/** Loaded only when an image is inserted. */
const browserCodec = () => (defaultCodec ??= import('./imageCodec').then((m) => m.createBrowserCodec()))

/**
 * The image to store: the optimized version when it is valid and worth it, otherwise `image` itself. Never throws.
 * `image` must have passed `validateImage`.
 */
export async function optimizeImage(image: ValidatedImage, { codec, settings = IMAGE_OPTIMIZATION }: { codec?: ImageCodec; settings?: OptimizationSettings } = {}): Promise<Optimized> {
  try {
    const using = codec ?? (await browserCodec())
    const plan = planOptimization(image, await using.capabilities(), settings)
    if (!plan) return { image, outcome: 'kept' }
    const result = await using.transcode(image.blob, plan)
    if (!result) return { image, outcome: 'kept' }
    const candidate = plan.candidates[result.candidate]
    // The same checks as any file, on the bytes themselves: signature, structure, limits, SHA-256.
    const checked = await validateImage(result.blob)
    if (checked.mime !== candidate.mime) throw new Error(`asked for ${candidate.mime}, got ${checked.mime}`)
    if (checked.width !== plan.width || checked.height !== plan.height) throw new Error(`asked for ${plan.width}×${plan.height}, got ${checked.width}×${checked.height}`)
    if (checked.animated || checked.orientation !== 1) throw new Error('unexpected animation or orientation')
    if (checked.size > plan.maxBytes) throw new Error('not smaller')
    // A file can be well formed and still not decode: it is decoded once more before the original is let go.
    const decoded = await using.measure(checked.blob)
    if (decoded.width !== plan.width || decoded.height !== plan.height) throw new Error(`decodes as ${decoded.width}×${decoded.height}`)
    return { image: { ...checked, originalName: image.originalName }, outcome: 'optimized' }
  } catch (error) {
    console.warn('Image kept as it was: it could not be optimized', error)
    return { image, outcome: 'failed' }
  }
}
