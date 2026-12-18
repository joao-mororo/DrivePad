import { vi } from 'vitest'
import { assetsRepository } from '@/services/storage/assetsRepository'
import type { Asset } from '@/types/asset'

/** An ID like the ones in notes, always the same for the same number. */
export const assetId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
export const assetRef = (n: number, alt = `imagem ${n}`, rest = '') => `![${alt}](drivepad-asset:${assetId(n)}${rest})`

/**
 * Images for tests that mount an editor: jsdom can neither keep a Blob in the
 * database nor show one. Undone by `vi.restoreAllMocks`.
 */
export function fakeAssets() {
  const stored = new Map<string, { asset?: Asset; blob?: Blob }>()
  /** `blob:` addresses that still exist. */
  const live = new Map<string, Blob>()
  let created = 0
  const getMany = vi.spyOn(assetsRepository, 'getMany').mockImplementation(async (ids) => new Map(ids.flatMap((id) => (stored.get(id)?.asset ? [[id, stored.get(id)!.asset!] as const] : []))))
  const getBlob = vi.spyOn(assetsRepository, 'getBlob').mockImplementation(async (id) => stored.get(id)?.blob)
  URL.createObjectURL = (blob) => {
    const url = `blob:test/${++created}`
    live.set(url, blob as Blob)
    return url
  }
  URL.revokeObjectURL = (url) => void live.delete(url)
  return {
    live,
    getMany,
    getBlob,
    add(n: number, more: Partial<Asset> = {}, mime = 'image/png') {
      const blob = new Blob([new Uint8Array([n])], { type: mime })
      stored.set(assetId(n), { asset: { id: assetId(n), mime, size: 1, width: 300, height: 200, ...more } as Asset, blob })
    },
    remove: (n: number) => stored.delete(assetId(n)),
  }
}

/** What the browser does once it has the bytes. A width of 0: it could not read them. */
export function finishLoading(img: HTMLImageElement, width = 300, height = 200) {
  Object.defineProperties(img, { naturalWidth: { value: width, configurable: true }, naturalHeight: { value: height, configurable: true } })
  img.dispatchEvent(new Event('load'))
}
