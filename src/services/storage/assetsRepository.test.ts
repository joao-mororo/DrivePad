import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { validateImage } from '@/features/assets/validateImage'
import { fileOf, JPEG, png, WEBP } from '@/test/images'
import type { AssetFile } from '@/types/asset'
import type { NoteConflict } from '@/types/note'
import { AssetStorageError, createAssetsRepository, type AssetsRepository } from './assetsRepository'
import { createNotesRepository } from './notesRepository'
import { isQuotaError } from './storageErrors'

let db: DrivePadDatabase
let assets: AssetsRepository
let time = 0
const image = (data = png(), name = 'foto.png') => validateImage(fileOf(data, name))
const counts = () => Promise.all([db.assets.count(), db.assetBlobs.count()])
const refTo = (id: string) => `![foto](drivepad-asset:${id}#w=400)`
const link = (accountId: string, assetId: string, more: Partial<AssetFile> = {}): AssetFile => ({
  accountId, assetId, driveFileId: null, reservedDriveId: null, status: 'pending', retryCount: 0, nextAttemptAt: 0, lastError: null, ...more,
})

beforeEach(() => {
  time = 1000
  db = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  assets = createAssetsRepository(db, () => time)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await db.delete()
})

describe('storing and reading', () => {
  it('an image: what is known about it, and its bytes', async () => {
    const asset = await assets.create(await image(JPEG, 'praia.jpg'))
    expect(asset).toMatchObject({ mime: 'image/jpeg', size: JPEG.length, width: 6, height: 4, originalName: 'praia.jpg', createdAt: 1000, lastUsedAt: 1000 })
    expect(asset.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(await assets.get(asset.id)).toEqual(asset)
    const blob = (await assets.getBlob(asset.id))!
    expect(blob.type).toBe('image/jpeg')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(JPEG)
  })

  it('still there after the database is closed and opened again', async () => {
    const { id } = await assets.create(await image())
    db.close()
    await db.open()
    expect(await assets.check(id)).toBe('ok')
  })

  it('several at once, without the ones that are not here', async () => {
    const [a, b] = [await assets.create(await image(png(1, 1))), await assets.create(await image(WEBP.lossy))]
    expect([...(await assets.getMany([b.id, 'none', a.id, b.id])).keys()]).toEqual([b.id, a.id])
    expect((await assets.getMany([])).size).toBe(0)
  })

  it('listing never touches the table of the bytes', async () => {
    const asset = await assets.create(await image())
    db.close() // Dexie holds on to the browser's function from the moment it opens
    const opened: string[][] = []
    const original = IDBDatabase.prototype.transaction
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, names, ...rest) {
      opened.push([names].flat() as string[])
      return original.call(this, names, ...rest)
    })
    await db.open()
    opened.length = 0
    expect(await assets.list()).toEqual([asset])
    await assets.get(asset.id)
    await assets.getMany([asset.id])
    expect(opened.length).toBeGreaterThan(0)
    expect(opened.flat()).not.toContain('assetBlobs')
    expect(Object.values(asset).some((v) => (v as unknown) instanceof Blob)).toBe(false)
  })
})

describe('the same image again', () => {
  it('is the same asset, used now', async () => {
    const first = await assets.create(await image(png(), 'a.png'))
    time = 2000
    expect(await assets.create(await image(png(), 'b.png'))).toEqual({ ...first, lastUsedAt: 2000 })
    expect(await counts()).toEqual([1, 1])
  })
  it('even when stored twice at the same time, by two tabs', async () => {
    const other = new DrivePadDatabase(db.name)
    const [a, b] = await Promise.all([assets.create(await image()), createAssetsRepository(other).create(await image())])
    expect(a.id).toBe(b.id)
    expect(await counts()).toEqual([1, 1])
    other.close()
  })
  it('a different one of the same size is another asset', async () => {
    const [a, b] = [await image(png(3, 2, 1)), await image(png(3, 2, 2))]
    expect(a.size).toBe(b.size)
    expect((await assets.create(a)).id).not.toBe((await assets.create(b)).id)
  })
  it('brings the bytes back if they were gone, under the same ID', async () => {
    const { id } = await assets.create(await image())
    await db.assetBlobs.delete(id)
    expect((await assets.create(await image())).id).toBe(id)
    expect(await assets.check(id)).toBe('ok')
  })
})

describe('integrity', () => {
  it('tells what is wrong', async () => {
    const { id } = await assets.create(await image())
    expect([await assets.check(id), await assets.exists(id)]).toEqual(['ok', true])
    const bytes = png()
    bytes[60] ^= 1
    await db.assetBlobs.put({ id, blob: new Blob([bytes], { type: 'image/png' }) })
    expect(await assets.check(id)).toBe('damaged')
    await db.assetBlobs.delete(id)
    expect([await assets.check(id), await assets.exists(id)]).toEqual(['no-blob', false])
    expect([await assets.check('none'), await assets.exists('none')]).toEqual(['missing', false])
  })

  it.each([
    ['the bytes', 'assetBlobs'],
    ['what is known about it', 'assets'],
  ])('if %s cannot be stored, nothing is', async (_, table) => {
    const picture = await image()
    failOn(table, new DOMException('disk', 'UnknownError'))
    await expect(assets.create(picture)).rejects.toMatchObject({ name: 'AssetStorageError', kind: 'failed' })
    vi.restoreAllMocks()
    expect(await counts()).toEqual([0, 0])
    await assets.create(picture) // and it can be tried again
    expect(await counts()).toEqual([1, 1])
  })
})

/** The browser refuses to write in a table. */
function failOn(table: string, error: DOMException) {
  for (const method of ['add', 'put'] as const) {
    const original = IDBObjectStore.prototype[method]
    vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === table) throw error
      return original.apply(this, args)
    })
  }
}

describe('no space left', () => {
  it('a clear error, nothing half stored, and notes are still saved', async () => {
    const notes = createNotesRepository(db)
    const note = await notes.create({ content: 'antes' })
    const before = await assets.create(await image(png(1, 1)))
    failOn('assetBlobs', new DOMException('full', 'QuotaExceededError'))
    const refused = await assets.create(await image(JPEG)).catch((e) => e)
    expect(refused).toBeInstanceOf(AssetStorageError)
    expect(refused).toMatchObject({ kind: 'quota', message: 'Não há espaço neste dispositivo para guardar a imagem.' })
    expect(await counts()).toEqual([1, 1])
    expect(await assets.check(before.id)).toBe('ok')
    await notes.updateContent(note.id, 'depois', 'antes')
    expect((await notes.get(note.id))?.content).toBe('depois')
  })

  it('is recognized however it arrives', () => {
    const quota = new DOMException('full', 'QuotaExceededError')
    expect(isQuotaError(quota)).toBe(true)
    // What Chromium and Dexie gave in the real browser (phase 0).
    expect(isQuotaError(new Dexie.AbortError('QuotaExceededError', quota))).toBe(true)
    expect(isQuotaError(new Error('x', { cause: new Dexie.AbortError('y', quota) }))).toBe(true)
    const circular = new Error('x')
    circular.cause = circular
    for (const other of [new DOMException('x', 'AbortError'), new Error('QuotaExceededError'), circular, null, undefined, 'QuotaExceededError']) expect(isQuotaError(other)).toBe(false)
  })
})

describe('use', () => {
  it('records when it was last used', async () => {
    const [a, b] = [await assets.create(await image(png(1, 1))), await assets.create(await image(png(2, 2)))]
    time = 5000
    await assets.touch([a.id, 'none'])
    expect([(await assets.get(a.id))?.lastUsedAt, (await assets.get(b.id))?.lastUsedAt]).toEqual([5000, 1000])
  })

  it('several notes share one asset, and it stays while any of them needs it', async () => {
    const notes = createNotesRepository(db)
    const { id } = await assets.create(await image())
    const [a, b] = [await notes.create({ content: refTo(id) }), await notes.create({ content: `x ${refTo(id)}` })]
    expect(await assets.removeUnused(id)).toBe('in-use')
    await notes.updateContent(a.id, 'sem imagem', refTo(id))
    expect(await assets.removeUnused(id)).toBe('in-use')
    await notes.updateContent(b.id, 'sem imagem', `x ${refTo(id)}`)
    expect(await assets.removeUnused(id)).toBe('removed')
    expect(await counts()).toEqual([0, 0])
    expect(await assets.removeUnused(id)).toBe('missing')
  })

  it('deleted notes, conflicts and recovery copies count as use', async () => {
    const notes = createNotesRepository(db)
    const { id } = await assets.create(await image())
    const note = await notes.create({ content: refTo(id) })
    await notes.remove(note.id)
    expect(await assets.removeUnused(id)).toBe('in-use')
    await db.notes.update(note.id, { content: '', conflict: { remoteContent: refTo(id.toUpperCase()) } as NoteConflict })
    expect(await assets.removeUnused(id)).toBe('in-use')
    await db.notes.update(note.id, { conflict: null })
    await db.noteRevisions.add({ noteId: note.id, accountId: null, title: 'x', content: refTo(id), source: 'local', reason: 'conflict-resolved', createdAt: 1 })
    expect(await assets.removeUnused(id)).toBe('in-use')
    await db.noteRevisions.clear()
    expect(await assets.removeUnused(id)).toBe('removed')
  })
})

describe('accounts (only the table: nothing is synced yet)', () => {
  it('each one has its own record of the same asset', async () => {
    const { id } = await assets.create(await image())
    await db.assetFiles.bulkAdd([link('alice', id, { status: 'synced', driveFileId: 'f1' }), link('bob', id)])
    await db.assetFiles.update(['bob', id], { status: 'failed', retryCount: 2 })
    expect(await db.assetFiles.get(['alice', id])).toMatchObject({ status: 'synced', driveFileId: 'f1', retryCount: 0 })
    expect(await db.assetFiles.where('accountId').equals('bob').toArray()).toMatchObject([{ assetId: id, driveFileId: null, status: 'failed' }])
    await expect(db.assetFiles.add(link('alice', id))).rejects.toMatchObject({ name: 'ConstraintError' })
  })
  it('an image known to an account is not removed', async () => {
    const { id } = await assets.create(await image())
    await db.assetFiles.add(link('alice', id))
    expect(await assets.removeUnused(id)).toBe('in-use')
  })
  it('storing an image creates no record for an account, and nothing to sync', async () => {
    await assets.create(await image())
    expect([await db.assetFiles.count(), await db.syncQueue.count()]).toEqual([0, 0])
  })
})
