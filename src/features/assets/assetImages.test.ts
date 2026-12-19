import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { createAssetsRepository } from '@/services/storage/assetsRepository'
import { fileOf, gif, JPEG, png, WEBP } from '@/test/images'
import type { Asset } from '@/types/asset'
import { createAssetImages, LOAD_TIMEOUT_MS, RELEASE_DELAY_MS, type AssetImage } from './assetImages'
import { validateImage } from './validateImage'

/** `blob:` addresses that still exist. */
const live = new Set<string>()
beforeEach(() => {
  const { createObjectURL, revokeObjectURL } = URL
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    const url = createObjectURL.call(URL, blob)
    live.add(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    live.delete(url)
    revokeObjectURL.call(URL, url)
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  live.clear()
})

const asset = (id: string, more: Partial<Asset> = {}) => ({ id, width: 30, height: 20, size: 3, ...more }) as Asset
const bytes = (n = 3) => new Blob([new Uint8Array(n)], { type: 'image/png' })
const settle = () => vi.advanceTimersByTimeAsync(0)

/** A repository in memory that counts what is asked of it. */
function setup(stored: Record<string, { asset?: Asset; blob?: Blob }>) {
  vi.useFakeTimers()
  const repository = {
    getMany: vi.fn(async (ids: readonly string[]) => new Map(ids.flatMap((id) => (stored[id]?.asset ? [[id, stored[id].asset] as const] : [])))),
    getBlob: vi.fn(async (id: string) => stored[id]?.blob),
  }
  return { repository, images: createAssetImages(repository) }
}

describe('with the real database', () => {
  let db: DrivePadDatabase
  beforeEach(() => void (db = new DrivePadDatabase(`test-${crypto.randomUUID()}`)))
  afterEach(() => db.delete())

  it.each([['PNG', png(7, 5)], ['JPEG', JPEG], ['WebP', WEBP.lossy], ['animated GIF', gif(4, 3, { frames: 3 })]])('%s: the very same bytes, with their size', async (_, data) => {
    const repository = createAssetsRepository(db)
    const stored = await repository.create(await validateImage(fileOf(data)))
    const before = [await db.assets.toArray(), await db.assetBlobs.count()]
    const images = createAssetImages(repository)
    const seen: AssetImage[] = []
    const release = images.use(stored.id, () => seen.push(images.get(stored.id)))
    await vi.waitFor(() => expect(images.get(stored.id).state).toBe('ready'))
    const size = { width: stored.width, height: stored.height }
    expect(seen).toEqual([{ state: 'loading', size }, { state: 'ready', size, url: expect.stringMatching(/^blob:/) }])
    const shown = await (await fetch((seen[1] as { url: string }).url)).blob()
    expect(shown.type).toBe(stored.mime)
    expect(new Uint8Array(await shown.arrayBuffer())).toEqual(data)
    expect([await db.assets.toArray(), await db.assetBlobs.count()]).toEqual(before)
    release()
  })
})

describe('what can go wrong', () => {
  const error = () => vi.spyOn(console, 'error').mockImplementation(() => {})
  const stateOf = async (stored: { asset?: Asset; blob?: Blob }) => {
    const { images } = setup({ a: stored })
    images.use('a', () => {})
    await settle()
    return images.get('a')
  }
  it('not here at all, or only known by name', async () => {
    expect(await stateOf({})).toEqual({ state: 'unavailable' })
    expect(await stateOf({ asset: asset('a') })).toEqual({ state: 'unavailable' })
  })
  it('empty or cut short', async () => {
    expect(await stateOf({ asset: asset('a', { size: 0 }), blob: bytes(0) })).toEqual({ state: 'invalid' })
    expect(await stateOf({ asset: asset('a', { size: 30 }), blob: bytes(3) })).toEqual({ state: 'invalid' })
  })
  it.each([[0, 20], [-3, 2], [NaN, 2], [Infinity, 2], ['30', 20], [undefined, undefined]])('a size of %s × %s is left out, and the image is shown', async (width, height) => {
    expect(await stateOf({ asset: asset('a', { width, height } as never), blob: bytes() })).toMatchObject({ state: 'ready', size: null })
  })
  it('the bytes without the record are shown too', async () => {
    expect(await stateOf({ blob: bytes() })).toMatchObject({ state: 'ready', size: null })
  })
  it('the database fails, at either step', async () => {
    const log = error()
    for (const step of ['getMany', 'getBlob'] as const) {
      const { repository, images } = setup({ a: { asset: asset('a'), blob: bytes() } })
      repository[step].mockRejectedValue(new Error('closed'))
      images.use('a', () => {})
      await settle()
      expect(images.get('a')).toEqual({ state: 'unavailable' })
    }
    expect(log).toHaveBeenCalledTimes(2)
  })
  it('the database never answers, or answers late', async () => {
    const { repository, images } = setup({})
    let answer!: (blob: Blob) => void
    repository.getBlob.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    images.use('a', () => {})
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 1)
    expect(images.get('a').state).toBe('loading')
    await vi.advanceTimersByTimeAsync(1)
    expect(images.get('a').state).toBe('unavailable')
    answer(bytes())
    await settle()
    expect(images.get('a').state).toBe('ready')
  })
  it('the browser cannot show it: everyone is told, and the address goes away', async () => {
    const { images } = setup({ a: { asset: asset('a'), blob: bytes() } })
    const listeners = [vi.fn(), vi.fn()]
    for (const listener of listeners) images.use('a', listener)
    await settle()
    const { url } = images.get('a') as { url: string }
    images.reportInvalid('a', 'blob:older')
    expect(images.get('a').state).toBe('ready')
    images.reportInvalid('a', url)
    images.reportInvalid('a', url)
    expect(images.get('a')).toEqual({ state: 'invalid' })
    expect(live.size).toBe(0)
    for (const listener of listeners) expect(listener).toHaveBeenCalledTimes(3)
  })
})

describe('reading once, and letting go', () => {
  it('one image shown many times: one reading, one address, gone after the last one leaves', async () => {
    const { repository, images } = setup({ a: { asset: asset('a'), blob: bytes() } })
    const same = () => {}
    const releases = [images.use('a', same), images.use('a', same), images.use('a', same)]
    await settle()
    expect([repository.getMany.mock.calls.length, repository.getBlob.mock.calls.length, live.size]).toEqual([1, 1, 1])
    releases[0]()
    releases[0]() // twice is the same as once
    releases[1]()
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS * 2)
    expect(live.size).toBe(1)
    releases[2]()
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    expect(live.size).toBe(0)
  })
  it('coming back soon reads nothing; coming back later reads again', async () => {
    const { repository, images } = setup({ a: {} })
    images.use('a', () => {})()
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS - 1)
    images.use('a', () => {})()
    expect(repository.getBlob).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    // An image that was missing may be here by now.
    images.use('a', () => {})
    await settle()
    expect(repository.getBlob).toHaveBeenCalledTimes(2)
  })
  it('gone while it was being read: no address is created, and nobody is told', async () => {
    const { repository, images } = setup({})
    let answer!: (blob: Blob) => void
    repository.getBlob.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const listener = vi.fn()
    images.use('a', listener)()
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    answer(bytes())
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS)
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('300 images of a note: one query for what is known about them, nothing left at the end', async () => {
    const ids = Array.from({ length: 300 }, (_, i) => `id${i}`)
    const { repository, images } = setup(Object.fromEntries(ids.map((id) => [id, { asset: asset(id), blob: bytes() }])))
    const releases = ids.map((id) => images.use(id, () => {}))
    await settle()
    expect(repository.getMany).toHaveBeenCalledTimes(1)
    expect(repository.getBlob).toHaveBeenCalledTimes(300)
    expect(live.size).toBe(300)
    for (const release of releases) release()
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    expect(live.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('an image that is not here yet (the note came before it)', () => {
  it('whoever brings images is told which ones on screen are missing', async () => {
    const { images } = setup({ b: { asset: asset('b'), blob: bytes() } })
    const told: string[] = []
    images.onUnavailable((id) => told.push(id))
    const release = images.use('a', () => {})
    images.use('b', () => {})
    await settle()
    expect(told).toEqual(['a'])
    expect(images.unavailable()).toEqual(['a'])
    release()
    // Off screen: no longer asked for.
    expect(images.unavailable()).toEqual([])
  })

  it('shown by itself as soon as it arrives, without opening the note again', async () => {
    const stored: Record<string, { asset?: Asset; blob?: Blob }> = {}
    const { images, repository } = setup(stored)
    const listener = vi.fn()
    images.use('a', listener)
    await settle()
    expect(images.get('a')).toEqual({ state: 'unavailable' })

    stored.a = { asset: asset('a'), blob: bytes() }
    images.refresh('a')
    await settle()
    expect(images.get('a')).toMatchObject({ state: 'ready', size: { width: 30, height: 20 } })
    expect(repository.getBlob).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenCalled()
  })

  it('an image already shown, or not on screen, is not read again', async () => {
    const { images, repository } = setup({ a: { asset: asset('a'), blob: bytes() } })
    images.use('a', () => {})
    await settle()
    images.refresh('a')
    images.refresh('elsewhere')
    await settle()
    expect(repository.getBlob).toHaveBeenCalledTimes(1)
    expect(images.get('a').state).toBe('ready')
  })
})
