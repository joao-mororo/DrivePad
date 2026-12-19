import { AssetStorageError, assetsRepository, type AssetsRepository } from '@/services/storage/assetsRepository'
import type { Asset } from '@/types/asset'
import { ASSET_SCHEME } from './assetReferences'
import { optimizeImage, type Optimized } from './imageOptimization'
import { ImageValidationError, validateImage, type ValidatedImage } from './validateImage'

/**
 * Putting images into a note (docs/ARCHITECTURE.md §11.9). Whatever way they come (picked, pasted, dropped), they
 * go through here: checked by `validateImage`, optimized (`imageOptimization.ts`: smaller, WebP where possible, the
 * original when that fails or does not help), stored by `assetsRepository` (the very same bytes already here are
 * reused, not stored twice), and only then referred to in the text. Nothing here sends anything to Drive: the
 * sync of images finds the new references by itself. Nothing here touches the text of a note either: the caller
 * inserts what `imageBlock` returns, through the editor, as if it had been typed.
 */

/** For the file picker: what the browser is asked to offer. The bytes decide, not this. */
export const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'

export interface RefusedImage {
  /** The file's name, when it had one. */
  name: string | null
  /** Short, for the user. */
  message: string
}

export interface StoredImages {
  assets: Asset[]
  refused: RefusedImage[]
  /** Valid images left out because `cancelled` said so (another note opened meanwhile). Not stored. */
  cancelled: number
}

const nameOf = (file: Blob) => (file instanceof File && file.name ? file.name : null)

/** A file the browser itself says is not an image is not read: a video would only be "too large". */
const notAnImage = (file: Blob) => !!file.type && !file.type.startsWith('image/')

/**
 * Checks, optimizes and stores each image, one at a time (an image may be 10 MB, and is decoded to be optimized).
 * One that fails does not stop the others. `cancelled`: asked before each image, and again before storing it; the
 * ones left are counted in `cancelled`, without a message, and nothing of them is stored.
 */
export async function storeImages(
  files: readonly Blob[],
  {
    repository = assetsRepository,
    cancelled = () => false,
    optimize = optimizeImage,
  }: {
    repository?: Pick<AssetsRepository, 'create'> & Partial<Pick<AssetsRepository, 'findSame'>>
    cancelled?: () => boolean
    optimize?: (image: ValidatedImage) => Promise<Optimized>
  } = {},
): Promise<StoredImages> {
  const result: StoredImages = { assets: [], refused: [], cancelled: 0 }
  for (const [index, file] of files.entries()) {
    if (cancelled()) {
      result.cancelled += files.length - index
      break
    }
    const name = nameOf(file)
    try {
      if (notAnImage(file)) throw new ImageValidationError('unsupported')
      const original = await validateImage(file)
      // Already here exactly as it is (stored before optimization existed, or kept as it was): that one is reused.
      const known = await repository.findSame?.(original)
      const image = known ? original : (await optimize(original)).image
      if (cancelled()) {
        result.cancelled += files.length - index
        break
      }
      const asset = await repository.create(image)
      // The same image twice in one go is one asset, referred to twice.
      result.assets.push(asset)
    } catch (error) {
      if (!(error instanceof ImageValidationError) && !(error instanceof AssetStorageError)) console.error('Could not store an image', error)
      result.refused.push({ name, message: messageOf(error) })
    }
  }
  return result
}

function messageOf(error: unknown): string {
  if (error instanceof ImageValidationError) return error.message
  if (error instanceof AssetStorageError) return error.kind === 'quota' ? 'Não há espaço neste dispositivo para guardar a imagem.' : 'Não foi possível guardar a imagem neste dispositivo.'
  return 'Não foi possível guardar a imagem neste dispositivo.'
}

/** A description as it is written between the brackets: one line, and read back as the same text. */
export function escapeAlt(alt: string): string {
  return alt.replace(/\s*\n\s*/g, ' ').trim().replace(/[\\[\]]/g, '\\$&')
}

export const imageReference = (assetId: string, alt = '') => `![${escapeAlt(alt)}](${ASSET_SCHEME}${assetId})`

/**
 * What to insert in `text` in place of `from`–`to`: the references, one per line, on lines of their own. Line breaks
 * are only added where they are missing, so text before and after stays as it was.
 */
export function imageBlock(text: string, from: number, to: number, assetIds: readonly string[]): string {
  const before = text[from - 1]
  const after = text[to]
  const body = assetIds.map((id) => imageReference(id)).join('\n')
  return `${before !== undefined && before !== '\n' ? '\n' : ''}${body}${after !== undefined && after !== '\n' ? '\n' : ''}`
}

/**
 * Images on the clipboard, when they are what is being pasted. With text there too, the text wins: spreadsheets
 * and word processors put a picture of what was copied next to its text, and that text is what the user means.
 */
export function imagesToPaste(data: Pick<DataTransfer, 'getData' | 'files'> | null): File[] {
  if (!data || data.getData('text/plain')) return []
  return [...data.files].filter((file) => file.type.startsWith('image/'))
}

/** Something dragged from outside is a set of files (not text, and not a note of the side panel). */
export const isFileDrag = (data: Pick<DataTransfer, 'types'> | null) => !!data && [...data.types].includes('Files')

/** "Insert image" from the menus: whoever shows the editor opens the file picker. */
const pickerListeners = new Set<() => void>()
export const imagePicker = {
  open() {
    for (const listener of [...pickerListeners]) listener()
  },
  subscribe(listener: () => void) {
    pickerListeners.add(listener)
    return () => void pickerListeners.delete(listener)
  },
}

/** Opens the image itself, as stored, in a new tab. False when it is not on this device. */
export async function openOriginal(assetId: string, repository: Pick<AssetsRepository, 'getBlob'> = assetsRepository): Promise<boolean> {
  const blob = await repository.getBlob(assetId)
  if (!blob) return false
  const url = URL.createObjectURL(blob)
  window.open(url, '_blank', 'noopener')
  // The new tab has read it by then.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return true
}
