import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import { UNSEEN_MS } from '@/services/google/driveClient'
import { FakeDrive } from '@/test/fakeDrive'
import { bigPng, createImageDevice, withImages, type ImageDevice } from '@/test/imageHarness'
import { png } from '@/test/images'
import type { DriveUser } from '@/types/google'
import { createMemoryLock } from '@/utils/lock'

/**
 * What the sync of images must never do: write in the wrong account, hold up notes, or make a second
 * folder of images (docs/ARCHITECTURE.md §11.8).
 */

let drive: FakeDrive
let alice: DriveUser
let bob: DriveUser
let a: ImageDevice

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  bob = drive.addUser('bob')
  a = await createImageDevice(drive, alice)
  await a.prepareFolder()
})

afterEach(async () => {
  drive.onCall = null
  await a.close()
})

async function withImage(data = png()) {
  const asset = await a.addImage(data)
  await a.noteWith(asset.id)
  return asset
}

describe('another account signs in during a transfer', () => {
  it('during an upload: it stops, nothing goes to the new account, and the image waits for its own', async () => {
    const asset = await withImage(bigPng(5 * 1024 * 1024))
    drive.onCall = async (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 1) await a.signIn(bob)
    }
    expect(await a.syncImages()).toMatchObject({ status: 'cancelled' })
    drive.onCall = null

    // The part already on its way went to Alice's upload; nothing after it went anywhere.
    expect(drive.count('sendAssetChunk')).toBe(1)
    expect(drive.calls.filter((c) => c.userId === 'bob')).toHaveLength(0)
    expect(drive.assetFiles('bob')).toHaveLength(0)
    expect(drive.assetsFolders('bob')).toHaveLength(0)
    expect(await a.db.assetFiles.where('assetId').equals(asset.id).toArray()).toEqual([
      expect.objectContaining({ accountId: 'alice', status: 'pending', retryCount: 0, reservedDriveId: expect.stringMatching(/^reserved/) }),
    ])

    // Back to Alice: the upload is done under the same ID.
    const reserved = (await a.record(asset.id, 'alice'))?.reservedDriveId
    await a.signIn(alice)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.assetFiles('alice').map((f) => f.id)).toEqual([reserved])
  })

  it('during a download: what arrives is not kept, and nothing is written for the new account', async () => {
    const asset = await withImage()
    await a.sync()
    await a.syncImages()
    const b = await createImageDevice(drive, alice)
    await b.sync()
    drive.onCall = async (method) => {
      if (method === 'downloadAsset') await b.signIn(bob)
    }
    expect(await b.syncImages()).toMatchObject({ status: 'cancelled' })
    expect(await b.assets.exists(asset.id)).toBe(false)
    expect(await b.db.assetFiles.where('accountId').equals('bob').count()).toBe(0)
    expect((await b.record(asset.id, 'alice'))?.status).toBe('pending')
    await b.close()
  })

  it('a request that would leave after the switch is refused before it leaves', async () => {
    await withImage()
    // Switched while the folder was being looked at: the very next request is not sent.
    drive.onCall = async (method) => {
      if (method === 'getAssetFile' || method === 'listAssetFiles') await a.signIn(bob)
    }
    expect(await a.syncImages()).toMatchObject({ status: 'cancelled' })
    expect(drive.calls.filter((c) => c.userId === 'bob')).toHaveLength(0)
  })
})

describe('two accounts on one device', () => {
  it('the same image in notes of each: sent to each, with a record for each', async () => {
    const asset = await withImage()
    expect(await a.syncImages()).toMatchObject({ uploaded: 1 })
    await a.signIn(bob)
    await a.prepareFolder()
    await a.notes.create({ format: 'markdown', content: `![](drivepad-asset:${asset.id})`, accountId: 'bob' })
    expect(await a.syncImages()).toMatchObject({ uploaded: 1 })

    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(drive.assetFiles('bob')).toHaveLength(1)
    expect(drive.assetFiles('bob')[0].parents).toEqual([drive.assetsFolders('bob')[0].id])
    expect(await a.record(asset.id, 'alice')).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('alice')[0].id })
    expect(await a.record(asset.id, 'bob')).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('bob')[0].id })
  })

  it("an account's run never touches the other's records or notes", async () => {
    const mine = await withImage(png(3, 2, 1))
    await a.signIn(bob)
    await a.prepareFolder()
    const his = await a.addImage(png(3, 2, 2))
    await a.notes.create({ format: 'markdown', content: `![](drivepad-asset:${his.id})`, accountId: 'bob' })
    await a.syncImages()
    expect(drive.assetFiles('bob').map((f) => f.appProperties?.drivepadAssetId)).toEqual([his.id])
    expect(await a.record(mine.id, 'bob')).toBeUndefined()
    expect(await a.record(mine.id, 'alice')).toBeUndefined() // Alice's run has not happened yet
  })
})

describe('two tabs at once', () => {
  it('one upload, one file, one folder', async () => {
    const lock = createMemoryLock()
    const tab1 = withImages(a, drive, { withLock: lock })
    const asset = await withImage()
    // The second tab: same database, same account, same lock (Web Locks are per origin).
    const tab2 = withImages({ ...a }, drive, { withLock: lock })
    const [r1, r2] = await Promise.all([tab1.syncImages(), tab2.syncImages()])
    expect(r1.uploaded + r2.uploaded).toBe(1)
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(drive.assetsFolders('alice')).toHaveLength(1)
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced' })
  })

  it('a tab closed during an upload: the upload is taken up again by the next run, under the same ID', async () => {
    const asset = await withImage()
    const [reserved] = await drive.client(async () => 'token:alice').generateIds(1)
    await a.assetStore.ensureRecords('alice', [asset.id])
    await a.db.assetFiles.update(['alice', asset.id], { status: 'uploading', reservedDriveId: reserved })
    expect(await a.syncImages()).toMatchObject({ uploaded: 1 })
    expect(drive.assetFiles('alice').map((f) => f.id)).toEqual([reserved])
  })
})

describe('notes never wait for images', () => {
  it('Drive refuses every image: the notes go all the same', async () => {
    await withImage()
    drive.storageLimit = 0
    const notes = await a.sync()
    expect(notes).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(await a.syncImages()).toMatchObject({ status: 'error' })
    // And the next notes go too.
    await a.notes.create({ format: 'markdown', content: 'outra', accountId: 'alice' })
    expect(await a.sync()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.noteFiles('alice')).toHaveLength(2)
  })

  it('an image upload in progress does not hold up a sync of notes', async () => {
    await withImage(bigPng(3 * 1024 * 1024))
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    drive.onCall = (method) => (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 1 ? held : undefined)
    const images = a.syncImages()
    await vi.waitFor(() => expect(drive.count('sendAssetChunk')).toBe(1), { timeout: 10_000 })

    expect(await a.sync()).toMatchObject({ status: 'ok', uploaded: 1 })
    release()
    expect(await images).toMatchObject({ status: 'ok', uploaded: 1 })
  })

  it('the sync of notes never sends, lists or brings an image', async () => {
    await withImage()
    await a.sync()
    const imageCalls = ['getAssetFile', 'listAssetFiles', 'createAssetsFolder', 'startAssetUpload', 'sendAssetChunk', 'downloadAsset', 'getStorageQuota']
    expect(drive.calls.filter((c) => imageCalls.includes(c.method))).toHaveLength(0)
  })
})

describe('the folder of images is never created twice', () => {
  it('the answer to its creation is lost, and Drive does not show it yet: the same reserved ID, then waiting for it', async () => {
    await withImage()
    drive.hideNew = true
    drive.failNext('createAssetsFolder', new DriveApiError('network', 0, 'timeout'), { afterApply: true })
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    const reserved = (await a.db.driveAccounts.get('alice'))?.assetsFolder?.reservedId
    expect(reserved).toMatch(/^reserved/)

    // Tried again with the same ID: 409. It exists; it is used by its ID, although nothing shows it.
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.assetsFolders('alice').map((f) => f.id)).toEqual([reserved])
    expect((await a.db.driveAccounts.get('alice'))?.assetsFolder).toMatchObject({ folderId: reserved, unseenSince: expect.any(Number) })
    expect(drive.assetFiles('alice')[0].parents).toEqual([reserved])

    // Shown at last: no longer "unseen".
    drive.unseen.clear()
    await a.expireImageBackoff()
    await withImage(png(3, 2, 7))
    await a.syncImages()
    expect((await a.db.driveAccounts.get('alice'))?.assetsFolder?.unseenSince).toBeUndefined()
    expect(drive.assetsFolders('alice')).toHaveLength(1)
  })

  it('confirmed and never shown for a long time: an error, and still no second folder', async () => {
    await withImage()
    drive.hideNew = true
    await a.syncImages()
    a.advance(UNSEEN_MS)
    await withImage(png(3, 2, 7))
    const result = await a.syncImages()
    expect(result.status).toBe('error')
    expect(result.message).toContain('ainda não aparece')
    expect(drive.assetsFolders('alice')).toHaveLength(1)
  })

  it('reconnecting the account keeps where the folder of images is', async () => {
    await withImage()
    await a.syncImages()
    const before = (await a.db.driveAccounts.get('alice'))?.assetsFolder
    await a.signIn(alice)
    expect((await a.db.driveAccounts.get('alice'))?.assetsFolder).toEqual(before)
  })

  it('two devices create it at once: both are used, the oldest one for new images, and nothing is deleted', async () => {
    const b = await createImageDevice(drive, alice)
    const asset = await withImage(png(3, 2, 1))
    await a.sync()
    await b.sync()
    const other = await b.addImage(png(3, 2, 2))
    await b.noteWith(other.id)
    await Promise.all([a.syncImages(), b.syncImages()])
    const folders = drive.assetsFolders('alice')
    expect(folders.length).toBeGreaterThanOrEqual(1)

    // Afterwards, each brings the other's image, wherever it is.
    await b.sync()
    await a.sync()
    // B looked before A had sent its image: it looks again after a wait.
    await b.expireImageBackoff()
    await a.syncImages()
    await b.syncImages()
    expect(await a.assets.exists(other.id)).toBe(true)
    expect(await b.assets.exists(asset.id)).toBe(true)
    expect(drive.assetsFolders('alice')).toHaveLength(folders.length)
    expect(drive.assetFiles('alice')).toHaveLength(2)

    // New images go to the oldest.
    const third = await a.addImage(png(3, 2, 3))
    await a.noteWith(third.id)
    await a.syncImages()
    const oldest = [...folders].sort((x, y) => x.createdTime.localeCompare(y.createdTime))[0]
    expect(drive.assetFiles('alice', third.id)[0].parents).toEqual([oldest.id])
    await b.close()
  })
})
