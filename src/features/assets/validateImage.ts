import type { ImageMime } from '@/types/asset'
import { sha256 } from '@/utils/sha256'
import { IMAGE_MAX_BYTES, IMAGE_MAX_PIXELS, IMAGE_MAX_SIDE, ORIGINAL_NAME_MAX_LENGTH } from './assetLimits'
import { detectFormat, MalformedImage, readStructure } from './imageFormats'

export type ImageProblem = 'empty' | 'too-large' | 'svg' | 'unsupported' | 'corrupted' | 'too-many-pixels' | 'unreadable'

const MESSAGES: Readonly<Record<ImageProblem, string>> = {
  empty: 'O arquivo está vazio.',
  'too-large': `A imagem passa do limite de ${IMAGE_MAX_BYTES / 1024 / 1024} MB.`,
  svg: 'Imagens SVG não são aceitas. Use PNG, JPEG, WebP ou GIF.',
  unsupported: 'Este arquivo não é uma imagem PNG, JPEG, WebP ou GIF.',
  corrupted: 'A imagem está incompleta ou danificada.',
  'too-many-pixels': `A imagem tem dimensões grandes demais. O limite é de ${IMAGE_MAX_PIXELS / 1e6} megapixels e ${IMAGE_MAX_SIDE} pixels de lado.`,
  unreadable: 'Não foi possível ler o arquivo.',
}

/** The message is meant for the user. */
export class ImageValidationError extends Error {
  readonly problem: ImageProblem
  constructor(problem: ImageProblem, options?: ErrorOptions) {
    super(MESSAGES[problem], options)
    this.name = 'ImageValidationError'
    this.problem = problem
  }
}

export interface ValidatedImage {
  /** The bytes that were checked, unchanged and in memory: the file on disk may change or go away. */
  blob: Blob
  mime: ImageMime
  size: number
  width: number
  height: number
  sha256: string
  originalName: string | null
  /** See ImageStructure: animated images are kept as they are. */
  animated: boolean
  /** EXIF orientation (JPEG), 1 to 8. */
  orientation: number
}

/**
 * The only way for an image into the app. What the browser says about the file
 * (type, extension) is never relied on: the format comes from the bytes, so a
 * PNG named `.jpg` is taken for the PNG it is, and a page named `.png` is refused.
 * Throws ImageValidationError.
 */
export async function validateImage(file: Blob): Promise<ValidatedImage> {
  if (file.size === 0) throw new ImageValidationError('empty')
  // Before reading it.
  if (file.size > IMAGE_MAX_BYTES) throw new ImageValidationError('too-large')
  let data: Uint8Array<ArrayBuffer>
  try {
    data = new Uint8Array(await file.arrayBuffer())
  } catch (error) {
    throw new ImageValidationError('unreadable', { cause: error })
  }
  const mime = detectFormat(data)
  if (!mime) throw new ImageValidationError(looksLikeSvg(data) ? 'svg' : 'unsupported')
  const { width, height, animated, orientation } = structureOf(data, mime)
  if (Math.max(width, height) > IMAGE_MAX_SIDE || width * height > IMAGE_MAX_PIXELS) throw new ImageValidationError('too-many-pixels')
  return {
    blob: new Blob([data], { type: mime }),
    mime,
    size: data.length,
    width,
    height,
    sha256: await sha256(data),
    originalName: file instanceof File ? cleanName(file.name) : null,
    animated,
    orientation,
  }
}

function structureOf(data: Uint8Array, mime: ImageMime) {
  try {
    return readStructure(data, mime)
  } catch (error) {
    if (error instanceof MalformedImage) throw new ImageValidationError('corrupted', { cause: error })
    throw error
  }
}

const looksLikeSvg = (data: Uint8Array) => /<svg[\s>]/i.test(new TextDecoder().decode(data.subarray(0, 4096)))

/** Only to be shown: without folders or control characters. */
function cleanName(name: string): string | null {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return Array.from(clean).slice(0, ORIGINAL_NAME_MAX_LENGTH).join('') || null
}
