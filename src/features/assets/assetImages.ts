import { assetsRepository, type AssetsRepository } from '@/services/storage/assetsRepository'

export interface ImageSize {
  width: number
  height: number
}

/**
 * - `loading`: being read. The size comes first, to keep the place of the image.
 * - `ready`: `url` can be shown.
 * - `unavailable`: the note refers to it, but it is not on this device (or could not be read).
 * - `invalid`: it is here, but is not an image the browser can show.
 */
export type AssetImage =
  | { state: 'loading'; size: ImageSize | null }
  | { state: 'ready'; url: string; size: ImageSize | null }
  | { state: 'unavailable' }
  | { state: 'invalid' }

/** An image that just left the screen often comes back (scrolling, changing modes, editing around it). */
export const RELEASE_DELAY_MS = 2000
/** Nothing is "loading" forever, not even if the database never answers. */
export const LOAD_TIMEOUT_MS = 15_000

const LOADING: AssetImage = { state: 'loading', size: null }

interface Entry {
  image: AssetImage
  listeners: Set<() => void>
  release: ReturnType<typeof setTimeout> | null
  timeout: ReturnType<typeof setTimeout>
}

function sizeOf(width: unknown, height: unknown): ImageSize | null {
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
  return valid(width) && valid(height) ? { width, height } : null
}

/**
 * The images on screen, in either mode. However many times one is shown, it is
 * read once and has one `blob:` address, which exists only while it is in use.
 * Only reads: neither the image nor the note is ever changed.
 */
export function createAssetImages(repository: Pick<AssetsRepository, 'getMany' | 'getBlob'>) {
  const entries = new Map<string, Entry>()
  const unavailableListeners = new Set<(id: string) => void>()

  const set = (entry: Entry, image: AssetImage) => {
    if (entry.image.state === 'ready') URL.revokeObjectURL(entry.image.url)
    if (image.state !== 'loading') clearTimeout(entry.timeout)
    entry.image = image
    for (const listener of [...entry.listeners]) listener()
    if (image.state === 'unavailable') {
      const id = [...entries].find(([, e]) => e === entry)?.[0]
      if (id) for (const listener of [...unavailableListeners]) listener(id)
    }
  }

  const startTimeout = (entry: Entry) => setTimeout(() => set(entry, { state: 'unavailable' }), LOAD_TIMEOUT_MS)

  // Images that appear together (a note being opened) are looked up together.
  let batch: { ids: string[]; found: ReturnType<AssetsRepository['getMany']> } | null = null
  const lookUp = (id: string) => {
    if (!batch) {
      const ids: string[] = []
      batch = {
        ids,
        found: Promise.resolve().then(() => {
          batch = null
          return repository.getMany(ids)
        }),
      }
    }
    batch.ids.push(id)
    return batch.found
  }

  const load = async (id: string, entry: Entry) => {
    /** Nobody waits for it any more. */
    const gone = () => entries.get(id) !== entry
    try {
      const asset = (await lookUp(id)).get(id)
      if (gone()) return
      const size = sizeOf(asset?.width, asset?.height)
      if (size && entry.image.state === 'loading') set(entry, { state: 'loading', size })
      const blob = await repository.getBlob(id)
      if (gone()) return
      if (!blob) set(entry, { state: 'unavailable' })
      // Cut short: browsers may take it as an image, and show nothing.
      else if (blob.size === 0 || (asset && blob.size !== asset.size)) set(entry, { state: 'invalid' })
      else set(entry, { state: 'ready', url: URL.createObjectURL(blob), size })
    } catch (error) {
      if (gone()) return
      console.error('Could not read an image', error)
      set(entry, { state: 'unavailable' })
    }
  }

  return {
    /** The same object until something changes. */
    get: (id: string): AssetImage => entries.get(id)?.image ?? LOADING,

    /** Keeps the image available until the returned function is called. `listener` is told of each change. */
    use(id: string, listener: () => void): () => void {
      let entry = entries.get(id)
      if (!entry) {
        const created = { image: LOADING, listeners: new Set(), release: null } as Omit<Entry, 'timeout'> as Entry
        created.timeout = startTimeout(created)
        entries.set(id, (entry = created))
        void load(id, entry)
      }
      const used = entry
      if (used.release) clearTimeout(used.release)
      used.release = null
      // Not the caller's function itself, which may be the same for two users.
      const notify = () => listener()
      used.listeners.add(notify)
      return () => {
        if (!used.listeners.delete(notify) || used.listeners.size > 0) return
        used.release = setTimeout(() => {
          entries.delete(id)
          clearTimeout(used.timeout)
          if (used.image.state === 'ready') URL.revokeObjectURL(used.image.url)
        }, RELEASE_DELAY_MS)
      }
    },

    /** The browser could not show what is at this address. */
    reportInvalid(id: string, url: string) {
      const entry = entries.get(id)
      if (entry?.image.state === 'ready' && entry.image.url === url) set(entry, { state: 'invalid' })
    },

    /** Images on screen that are not on this device: the sync of images brings these first. */
    unavailable: (): string[] => [...entries].filter(([, e]) => e.image.state === 'unavailable' && e.listeners.size > 0).map(([id]) => id),

    /** Told of each image on screen that turns out not to be here. */
    onUnavailable(listener: (id: string) => void): () => void {
      unavailableListeners.add(listener)
      return () => unavailableListeners.delete(listener)
    },

    /** The image may be here now (it was just downloaded): if it was unavailable, it is read again. */
    refresh(id: string) {
      const entry = entries.get(id)
      if (entry?.image.state !== 'unavailable') return
      entry.timeout = startTimeout(entry)
      set(entry, LOADING)
      void load(id, entry)
    },
  }
}

export type AssetImages = ReturnType<typeof createAssetImages>

export const assetImages = createAssetImages(assetsRepository)
