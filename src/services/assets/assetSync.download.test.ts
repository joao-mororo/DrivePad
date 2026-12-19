import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AUDIT_MS, MAX_ATTEMPTS, RECHECK_MS } from '@/services/assets/assetSyncEngine'
import { DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { createImageDevice, type ImageDevice } from '@/test/imageHarness'
import { png } from '@/test/images'
import { sha256Sync } from '@/test/sha256Sync'
import type { Asset } from '@/types/asset'
import type { DriveUser } from '@/types/google'

/**
 * Bringing images to a device whose notes show them, and what happens when they are not where they should be:
 * in the trash, deleted, damaged, or two different images under one ID (docs/ARCHITECTURE.md §11.8).
 */

let drive: FakeDrive
let alice: DriveUser
/** Has the images. */
let a: ImageDevice
/** Gets the notes, and then the images. */
let b: ImageDevice

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  a = await createImageDevice(drive, alice)
  b = await createImageDevice(drive, alice)
})

afterEach(async () => {
  await a.close()
  await b.close()
})

/** An image on A, in a note, sent with the note; B receives the note. */
async function shared(data = png()): Promise<Asset> {
  const asset = await a.addImage(data)
  await a.noteWith(asset.id)
  await a.sync()
  expect(await a.syncImages()).toMatchObject({ uploaded: 1 })
  await b.sync()
  return asset
}

const onB = (id: string) => b.assets.exists(id)
const assetsFolderId = () => drive.assetsFolders('alice')[0].id

describe('bringing an image', () => {
  it('the note arrives first; the image comes after, checked, under the same ID', async () => {
    const asset = await shared()
    expect(await onB(asset.id)).toBe(false)
    const result = await b.syncImages()
    expect(result).toMatchObject({ status: 'ok', downloaded: 1, stored: [asset.id] })
    expect(await b.assets.check(asset.id)).toBe('ok')
    expect(await b.assets.get(asset.id)).toMatchObject({ sha256: asset.sha256, size: asset.size, width: asset.width, height: asset.height, mime: 'image/png' })
    expect(await b.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('alice')[0].id })
    // Nothing is sent back, and nothing is created.
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(drive.assetsFolders('alice')).toHaveLength(1)
  })

  it('cut off while reading: nothing is kept, and it comes whole on the next attempt', async () => {
    const asset = await shared()
    drive.cutDownloads = [10]
    expect(await b.syncImages()).toMatchObject({ status: 'offline' })
    expect(await onB(asset.id)).toBe(false)
    expect(await b.record(asset.id)).toMatchObject({ status: 'pending', lastError: 'network' })

    await b.expireImageBackoff()
    expect(await b.syncImages()).toMatchObject({ downloaded: 1 })
    expect(await b.assets.check(asset.id)).toBe('ok')
  })

  it('the connection drops: waits, and is retried later', async () => {
    const asset = await shared()
    drive.failNext('downloadAsset', new DriveApiError('network', 0, 'timeout'))
    expect(await b.syncImages()).toMatchObject({ status: 'offline' })
    const record = await b.record(asset.id)
    expect(record).toMatchObject({ status: 'pending', retryCount: 1 })
    expect((await b.syncImages()).retryAt).toBe(record?.nextAttemptAt)
  })

  it('bytes that are not what Drive says they are: not kept, tried again, and in the end marked as failed', async () => {
    const asset = await shared()
    // Damaged after Drive computed the SHA-256 (what a broken connection or proxy would do).
    drive.files.get(drive.assetFiles('alice')[0].id)!.bytes = png(3, 2, 5)
    for (let i = 0; i < 8; i++) {
      await b.expireImageBackoff()
      await b.syncImages()
    }
    expect(await onB(asset.id)).toBe(false)
    expect(await b.record(asset.id)).toMatchObject({ status: 'failed', lastError: 'damaged-download' })
  })

  it('a file that is not an image: not kept, marked as failed, and recorded', async () => {
    const asset = await shared()
    const file = drive.assetFiles('alice')[0]
    const text = new TextEncoder().encode('isto não é uma imagem')
    Object.assign(file, { bytes: text, size: String(text.length), sha256Checksum: sha256Sync(text) })
    file.appProperties!.drivepadSha256 = sha256Sync(text)
    expect(await b.syncImages()).toMatchObject({ failed: 1 })
    expect(await onB(asset.id)).toBe(false)
    expect(await b.record(asset.id)).toMatchObject({ status: 'failed', lastError: 'invalid-image', mismatches: [expect.objectContaining({ kind: 'damaged' })] })
  })

  it('an image of a note in conflict, only on the other side: it comes too', async () => {
    const asset = await a.addImage()
    await b.sync()
    const [note] = await Promise.all([b.notes.create({ format: 'markdown', content: 'local', accountId: alice.permissionId })])
    await b.db.notes.update(note.id, {
      syncStatus: 'conflict',
      conflict: { kind: 'modified', remoteTitle: 'x', remoteContent: `![](drivepad-asset:${asset.id})`, remoteMd5: null, remoteName: null, remoteVersion: null, remoteModifiedTime: null, detectedAt: 1 },
    })
    await a.noteWith(asset.id)
    await a.sync()
    await a.syncImages()
    expect(await b.syncImages()).toMatchObject({ downloaded: 1 })
    expect(await onB(asset.id)).toBe(true)
  })
})

describe('order and network', () => {
  it('the image on screen comes first', async () => {
    const first = await a.addImage(png(3, 2, 1))
    const second = await a.addImage(png(3, 2, 2))
    const third = await a.addImage(png(3, 2, 3))
    await a.noteWith(first.id, second.id, third.id)
    await a.sync()
    await a.syncImages()
    await b.sync()
    const fileOf = new Map(drive.assetFiles('alice').map((f) => [f.id, f.appProperties!.drivepadAssetId]))

    await b.syncImages({ wanted: [third.id] })
    const order = drive.calls.filter((c) => c.method === 'downloadAsset' && c.userId === 'alice').map((c) => fileOf.get(c.args[0] as string))
    expect(order[0]).toBe(third.id)
    expect(order).toHaveLength(3)
  })

  it('images of the most recent notes before the others', async () => {
    const old = await a.addImage(png(3, 2, 1))
    const recent = await a.addImage(png(3, 2, 2))
    await a.noteWith(old.id)
    for (let i = 0; i < 25; i++) await a.notes.create({ format: 'markdown', content: `nota ${i}`, accountId: alice.permissionId })
    await a.noteWith(recent.id)
    await a.sync()
    await a.syncImages()
    await b.sync()
    // B received them all at once: "recent" goes by the dates the notes have.
    const fileOf = new Map(drive.assetFiles('alice').map((f) => [f.id, f.appProperties!.drivepadAssetId]))
    await b.syncImages()
    const order = drive.calls.filter((c) => c.method === 'downloadAsset').map((c) => fileOf.get(c.args[0] as string))
    expect(order).toEqual([recent.id, old.id])
  })

  it('on mobile data, only what is on screen comes; the rest waits, without requests', async () => {
    const shown = await a.addImage(png(3, 2, 1))
    const other = await a.addImage(png(3, 2, 2))
    await a.noteWith(shown.id, other.id)
    await a.sync()
    await a.syncImages()
    await b.sync()

    const before = drive.calls.length
    expect(await b.syncImages({ background: false })).toMatchObject({ status: 'idle', deferred: 2 })
    expect(drive.calls.length).toBe(before)

    expect(await b.syncImages({ background: false, wanted: [shown.id] })).toMatchObject({ downloaded: 1, deferred: 1 })
    expect(await onB(shown.id)).toBe(true)
    expect(await onB(other.id)).toBe(false)
  })
})

describe('the trash, and files that are gone', () => {
  it('an image in the trash, with no copy here: taken out of the trash, then brought', async () => {
    const asset = await shared()
    const file = drive.assetFiles('alice')[0]
    drive.userTrash(file.id)
    expect(await b.syncImages()).toMatchObject({ downloaded: 1, restored: 1, uploaded: 0 })
    expect(drive.isTrashed(file)).toBe(false)
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await onB(asset.id)).toBe(true)
  })

  it('the folder of images in the trash: a new one, and the images are taken out of the trash into it', async () => {
    const asset = await shared()
    const old = assetsFolderId()
    drive.userTrash(old)
    expect(await b.syncImages()).toMatchObject({ downloaded: 1, restored: 1 })
    const live = drive.assetsFolders('alice').filter((f) => !drive.isTrashed(f))
    expect(live).toHaveLength(1)
    expect(live[0].id).not.toBe(old)
    const file = drive.assetFiles('alice')[0]
    expect(file.parents).toEqual([live[0].id])
    expect(drive.isTrashed(file)).toBe(false)
    expect(await onB(asset.id)).toBe(true)
  })

  it('deleted from Drive, with a copy here: sent again, as soon as the daily check notices', async () => {
    const asset = await shared()
    drive.userDeleteForever(drive.assetFiles('alice')[0].id)
    // Synced, and nothing pending: without the check, nothing is asked.
    const before = drive.calls.length
    expect(await a.syncImages()).toMatchObject({ status: 'idle' })
    expect(drive.calls.length).toBe(before)

    a.advance(AUDIT_MS)
    expect(await a.syncImages({ audit: true })).toMatchObject({ uploaded: 1 })
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('alice')[0].id })
    // Once a day at most.
    const calls = drive.calls.length
    expect(await a.syncImages({ audit: true })).toMatchObject({ status: 'idle' })
    expect(drive.calls.length).toBe(calls)
    a.advance(AUDIT_MS)
    expect(await a.syncImages({ audit: true })).toMatchObject({ status: 'ok', uploaded: 0 })
    expect(drive.calls.length).toBeGreaterThan(calls)
  })

  it('in the trash, with a copy here: taken out of the trash, not sent again', async () => {
    await shared()
    const file = drive.assetFiles('alice')[0]
    drive.userTrash(file.id)
    a.advance(AUDIT_MS)
    expect(await a.syncImages({ audit: true })).toMatchObject({ restored: 1, uploaded: 0 })
    expect(drive.isTrashed(file)).toBe(false)
    expect(drive.count('startAssetUpload')).toBe(1)
  })

  it('the note arrives before the image: unavailable for now, and brought as soon as it is in Drive', async () => {
    const asset = await a.addImage()
    await a.noteWith(asset.id)
    await a.sync()
    await b.sync()
    // A has not sent the image yet.
    expect(await b.syncImages()).toMatchObject({ status: 'ok', downloaded: 0 })
    const waiting = await b.record(asset.id)
    expect(waiting).toMatchObject({ status: 'missing', retryCount: 1 })
    expect((await b.syncImages()).retryAt).toBe(waiting?.nextAttemptAt)

    await a.syncImages()
    await b.expireImageBackoff()
    expect(await b.syncImages()).toMatchObject({ downloaded: 1, stored: [asset.id] })
    expect(await b.record(asset.id)).toMatchObject({ status: 'synced', retryCount: 0 })
  })

  it('deleted from Drive, and no copy here: missing; looked for with longer waits, then only when shown or when notes come', async () => {
    const asset = await shared()
    drive.userDeleteForever(drive.assetFiles('alice')[0].id)
    expect(await b.syncImages()).toMatchObject({ status: 'ok', downloaded: 0 })
    expect(await b.record(asset.id)).toMatchObject({ status: 'missing', driveFileId: null })

    let waits = 0
    for (let i = 0; i < 20; i++) {
      await b.db.assetFiles.toCollection().modify({ nextAttemptAt: 0 })
      if ((await b.syncImages()).status === 'idle') break
      waits++
    }
    expect(waits).toBe(MAX_ATTEMPTS - 1)
    expect((await b.syncImages()).retryAt).toBeNull()
    const before = drive.calls.length
    expect(await b.syncImages()).toMatchObject({ status: 'idle' })
    expect(drive.calls.length).toBe(before)

    // A sends it again (its daily check); B finds it when the note is opened.
    a.advance(AUDIT_MS)
    await a.syncImages({ audit: true })
    b.advance(RECHECK_MS)
    expect(await b.syncImages({ wanted: [asset.id] })).toMatchObject({ downloaded: 1 })
    expect(await onB(asset.id)).toBe(true)
  })

  it('missing for a long time, and notes came: looked for again', async () => {
    const asset = await shared()
    const file = drive.assetFiles('alice')[0]
    drive.files.delete(file.id)
    await b.db.assetFiles.put({ accountId: 'alice', assetId: asset.id, driveFileId: null, reservedDriveId: null, status: 'missing', retryCount: MAX_ATTEMPTS, nextAttemptAt: 0, lastError: null, checkedAt: 0 })
    expect(await b.syncImages()).toMatchObject({ status: 'idle' })
    drive.files.set(file.id, file)
    expect(await b.syncImages({ audit: true })).toMatchObject({ downloaded: 1 })
  })
})

describe('the same ID, other bytes', () => {
  it('two different images in Drive under one ID: neither is chosen, both stay, and it is recorded', async () => {
    const asset = await shared(png(3, 2, 1))
    const other = png(3, 2, 2)
    drive.addAssetFile('alice', assetsFolderId(), { assetId: asset.id, bytes: other })
    expect(await b.syncImages()).toMatchObject({ failed: 1, downloaded: 0 })
    expect(await onB(asset.id)).toBe(false)
    const record = await b.record(asset.id)
    expect(record).toMatchObject({ status: 'failed', lastError: 'divergent' })
    expect(record?.mismatches?.map((m) => m.sha256).sort()).toEqual([asset.sha256, sha256Sync(other)].sort())
    expect(drive.assetFiles('alice')).toHaveLength(2)
    expect(drive.count('downloadAsset')).toBe(0)
  })

  it('the device with the image keeps its own and sends it; the other file stays as it is', async () => {
    const asset = await a.addImage(png(3, 2, 1))
    await a.noteWith(asset.id)
    await a.sync()
    await a.syncImages() // creates the folder and sends it
    const mine = drive.assetFiles('alice')[0]
    drive.userDeleteForever(mine.id)
    const other = drive.addAssetFile('alice', assetsFolderId(), { assetId: asset.id, bytes: png(3, 2, 2) })

    a.advance(AUDIT_MS)
    expect(await a.syncImages({ audit: true })).toMatchObject({ uploaded: 1 })
    const files = drive.assetFiles('alice')
    expect(files).toHaveLength(2)
    expect(files.map((f) => f.sha256Checksum).sort()).toEqual([asset.sha256, other.sha256Checksum].sort())
    expect(await a.assets.check(asset.id)).toBe('ok')
    expect((await a.record(asset.id))?.mismatches).toEqual([expect.objectContaining({ driveFileId: other.id, kind: 'different' })])
  })

  it('another image under this ID already here: it is not replaced, and the one in Drive is not stored', async () => {
    const asset = await shared(png(3, 2, 1))
    const local = await b.assets.storeAs(asset.id, { ...(await validateLocal(png(3, 2, 9))) })
    expect(local).toBe('stored')
    // B has its own bytes: for B the image is here, and it goes to Drive as a second file.
    expect(await b.syncImages()).toMatchObject({ uploaded: 1 })
    expect(drive.assetFiles('alice')).toHaveLength(2)
    expect((await b.assets.get(asset.id))?.sha256).toBe(sha256Sync(png(3, 2, 9)))
    // A device without it sees two images under one ID, and chooses neither.
    const c = await createImageDevice(drive, alice)
    await c.sync()
    expect(await c.syncImages()).toMatchObject({ failed: 1 })
    expect(await c.record(asset.id)).toMatchObject({ status: 'failed', lastError: 'divergent' })
    await c.close()
  })

  it('a file whose bytes are not what it claims: not used, recorded as damaged', async () => {
    const asset = await shared()
    drive.userDeleteForever(drive.assetFiles('alice')[0].id)
    const damaged = drive.addAssetFile('alice', assetsFolderId(), { assetId: asset.id, bytes: png(3, 2, 4), sha256: asset.sha256 })
    expect(await b.syncImages()).toMatchObject({ downloaded: 0 })
    expect(await b.record(asset.id)).toMatchObject({ status: 'missing', mismatches: [expect.objectContaining({ driveFileId: damaged.id, kind: 'damaged' })] })
  })
})

describe('records lost', () => {
  it('rebuilt from the notes and from Drive: nothing is sent again or brought again', async () => {
    const asset = await shared()
    await b.syncImages()
    await a.db.assetFiles.clear()
    await b.db.assetFiles.clear()
    const sent = drive.count('startAssetUpload')
    const ids = drive.count('generateIds')

    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 0 })
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('alice')[0].id })
    // B has it already: nothing to find out.
    expect(await b.syncImages()).toMatchObject({ status: 'ok', downloaded: 0 })
    expect(drive.count('startAssetUpload')).toBe(sent)
    expect(drive.count('generateIds')).toBe(ids)
    expect(drive.count('downloadAsset')).toBe(1)
  })

  it('the folder of images is found again, and not created a second time', async () => {
    await shared()
    await a.db.driveAccounts.update(alice.permissionId, { assetsFolder: undefined })
    await a.db.assetFiles.clear()
    await a.syncImages()
    expect(drive.assetsFolders('alice')).toHaveLength(1)
  })
})

async function validateLocal(data: Uint8Array<ArrayBuffer>) {
  const { validateImage } = await import('@/features/assets/validateImage')
  return validateImage(new Blob([data]))
}
