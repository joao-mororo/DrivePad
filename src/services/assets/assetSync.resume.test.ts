import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import { UPLOAD_CHUNK_BYTES } from '@/services/google/driveClient'
import { FakeDrive } from '@/test/fakeDrive'
import { bigPng, createImageDevice, withImages, type ImageDevice } from '@/test/imageHarness'
import type { DriveUser } from '@/types/google'

/**
 * An upload cut off (docs/ARCHITECTURE.md §11.8), in the two cases that are not the same:
 * - the tab stays open: the address of the upload is still in memory, and the upload goes on from the byte Drive
 *   has, even in a later run;
 * - the tab is closed: the address is lost (it is never stored). The reserved ID is looked at first, and a new
 *   upload is started under the same ID. Never a second file, never another file's bytes replaced.
 */

let drive: FakeDrive
let alice: DriveUser
let a: ImageDevice

const timeout = () => new DriveApiError('network', 0, 'timeout')
const MB = 1024 * 1024
/** Where each part sent started. */
const offsets = () => drive.calls.filter((c) => c.method === 'sendAssetChunk').map((c) => c.args[1])
/** What the next start of the app sees: the same database, and nothing of this tab's memory. */
const reopen = () => withImages(a, drive)

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  a = await createImageDevice(drive, alice)
  await a.prepareFolder()
})

afterEach(async () => {
  await a.close()
})

async function withImage(bytes = 5 * MB) {
  const asset = await a.addImage(bigPng(bytes))
  await a.noteWith(asset.id)
  return asset
}

/** The first part arrives; the second does not, and Drive cannot be asked either: the network is gone. */
function networkGoneAtSecondPart() {
  drive.onCall = (method) => {
    if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 2) {
      drive.failNext('sendAssetChunk', timeout())
      drive.failNext('askAssetUpload', timeout())
      drive.onCall = null
    }
  }
}

describe('cut off with the tab open', () => {
  it('the network comes back later: the same upload goes on from the byte Drive has, and nothing is sent twice', async () => {
    const asset = await withImage()
    networkGoneAtSecondPart()
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    expect(offsets()).toEqual([0, UPLOAD_CHUNK_BYTES])

    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.count('startAssetUpload')).toBe(1)
    // Asked how far it got, then only what was missing.
    expect(offsets()).toEqual([0, UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES, 2 * UPLOAD_CHUNK_BYTES])
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(drive.assetFiles('alice')[0]).toMatchObject({ id: (await a.record(asset.id))?.driveFileId, sha256Checksum: asset.sha256 })
  })

  it('the last part arrived and its answer was lost: the file is found, and nothing more is sent', async () => {
    const asset = await withImage(3 * MB)
    // The last part arrives; neither its answer nor the question after it does.
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 2) {
        drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
        drive.failNext('askAssetUpload', timeout())
        drive.onCall = null
      }
    }
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    expect(drive.assetFiles('alice')).toHaveLength(1)

    await a.expireImageBackoff()
    const sentBefore = drive.count('sendAssetChunk')
    expect(await a.syncImages()).toMatchObject({ status: 'ok' })
    expect(drive.count('sendAssetChunk')).toBe(sentBefore)
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('alice')[0].id })
  })

  it('the upload expired meanwhile: a new one, under the same reserved ID', async () => {
    const asset = await withImage()
    networkGoneAtSecondPart()
    await a.syncImages()
    const { reservedDriveId } = (await a.record(asset.id))!
    drive.expireSessions()

    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.count('startAssetUpload')).toBe(2)
    expect(drive.count('generateIds')).toBe(2) // the folder, and this image once
    expect(drive.assetFiles('alice').map((f) => f.id)).toEqual([reservedDriveId])
  })

  it('the address of the upload is never written anywhere', async () => {
    await withImage()
    networkGoneAtSecondPart()
    await a.syncImages()
    const [session] = drive.sessions.keys()
    const everything = JSON.stringify(await Promise.all(a.db.tables.map((t) => t.toArray())))
    expect(everything).not.toContain(new URL(session).searchParams.get('upload_id'))
    expect(everything).not.toContain('uploadType')
  })

  it('another account signed in meanwhile: its runs never use the upload of the first', async () => {
    const bob = drive.addUser('bob')
    const asset = await withImage()
    networkGoneAtSecondPart()
    await a.syncImages()
    await a.signIn(bob)
    await a.prepareFolder()
    await a.noteWith(asset.id)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.assetFiles('bob')).toHaveLength(1)
    // Bob's upload has a session of its own, started from the first byte.
    expect(drive.calls.filter((c) => c.method === 'sendAssetChunk' && c.userId === 'bob').map((c) => c.args[1])).toEqual([0, UPLOAD_CHUNK_BYTES, 2 * UPLOAD_CHUNK_BYTES])
    expect(drive.assetFiles('alice')).toHaveLength(0)
  })
})

describe('two tabs', () => {
  it('each has its own upload under the same reserved ID: whichever ends first makes the file, and there is never a second', async () => {
    const asset = await withImage()
    // Tab 1 is cut off, with its upload in memory.
    networkGoneAtSecondPart()
    await a.syncImages()
    const tab1 = a.imageEngine
    // Tab 2 does not know that upload: it starts one of its own, under the same ID, and is cut off too.
    reopen()
    await a.expireImageBackoff()
    networkGoneAtSecondPart()
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 4) {
        drive.failNext('sendAssetChunk', timeout())
        drive.failNext('askAssetUpload', timeout())
        drive.onCall = null
      }
    }
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    expect(drive.count('startAssetUpload')).toBe(2)
    const { reservedDriveId } = (await a.record(asset.id))!

    // Tab 1 goes on with its own and finishes it.
    await a.expireImageBackoff()
    expect(await tab1.run('alice')).toMatchObject({ status: 'ok', uploaded: 1 })
    // Tab 2 looks at the reserved ID first: done, and nothing more is sent.
    await a.db.assetFiles.update(['alice', asset.id], { status: 'pending', nextAttemptAt: 0 })
    const parts = drive.count('sendAssetChunk')
    expect(await a.syncImages()).toMatchObject({ status: 'ok' })
    expect(drive.count('sendAssetChunk')).toBe(parts)
    expect(drive.assetFiles('alice').map((f) => f.id)).toEqual([reservedDriveId])
    expect(drive.assetFiles('alice')[0].sha256Checksum).toBe(asset.sha256)
  })
})

describe('the tab closed during an upload', () => {
  /** Two parts of three sent, then the tab is gone: the record stays "uploading", as it was. */
  async function closedHalfway() {
    const asset = await withImage()
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 3) {
        drive.failNext('sendAssetChunk', timeout())
        drive.failNext('askAssetUpload', timeout())
        drive.onCall = null
      }
    }
    await a.syncImages()
    await a.db.assetFiles.update(['alice', asset.id], { status: 'uploading' })
    return asset
  }

  it('the next start looks at the reserved ID, then sends the image again under it: one file', async () => {
    const asset = await closedHalfway()
    const { reservedDriveId } = (await a.record(asset.id))!
    const before = drive.calls.length
    reopen()
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    const after = drive.calls.slice(before).map((c) => c.method)
    // Looked at before a new upload is started.
    expect(after.indexOf('getAssetFile', after.indexOf('getStorageQuota'))).toBeLessThan(after.indexOf('startAssetUpload'))
    expect(drive.count('startAssetUpload')).toBe(2)
    expect(drive.count('generateIds')).toBe(2)
    // The address of the first upload is gone: it starts from the first byte.
    expect(offsets().slice(-3)).toEqual([0, UPLOAD_CHUNK_BYTES, 2 * UPLOAD_CHUNK_BYTES])
    expect(drive.assetFiles('alice').map((f) => f.id)).toEqual([reservedDriveId])
    expect(drive.assetFiles('alice')[0].sha256Checksum).toBe(asset.sha256)
  })

  it('the last part had arrived: the file is found under the reserved ID, and nothing is sent', async () => {
    const asset = await withImage(3 * MB)
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 2) {
        drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
        drive.failNext('askAssetUpload', timeout())
        drive.onCall = null
      }
    }
    await a.syncImages()
    await a.db.assetFiles.update(['alice', asset.id], { status: 'uploading' })
    reopen()
    await a.expireImageBackoff()
    const sent = drive.count('sendAssetChunk')
    expect(await a.syncImages()).toMatchObject({ status: 'ok' })
    expect(drive.count('sendAssetChunk')).toBe(sent)
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect((await a.record(asset.id))?.status).toBe('synced')
  })

  it('the last part had arrived, and Drive does not show the file yet: the new upload is refused, and nothing is duplicated', async () => {
    const asset = await withImage(3 * MB)
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 2) {
        drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
        drive.failNext('askAssetUpload', timeout())
        drive.onCall = null
      }
    }
    await a.syncImages()
    const [file] = drive.assetFiles('alice')
    drive.unseen.add(file.id)
    reopen()
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'error' })
    expect(await a.record(asset.id)).toMatchObject({ status: 'pending', lastError: 'unseen', reservedDriveId: file.id })

    drive.unseen.delete(file.id)
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok' })
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: file.id })
  })

  it('if Drive only looks at the ID when the last part arrives: the same, and it is not counted as a refusal', async () => {
    drive.idCheckedAtStart = false
    const asset = await withImage(3 * MB)
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 2) {
        drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
        drive.failNext('askAssetUpload', timeout())
        drive.onCall = null
      }
    }
    await a.syncImages()
    const [file] = drive.assetFiles('alice')
    drive.unseen.add(file.id)
    reopen()
    await a.expireImageBackoff()
    const { retryCount } = (await a.record(asset.id))!
    expect(await a.syncImages()).toMatchObject({ status: 'error' })
    expect(await a.record(asset.id)).toMatchObject({ status: 'pending', lastError: 'unseen', retryCount: retryCount + 1 })
    expect(drive.assetFiles('alice')).toHaveLength(1)

    drive.unseen.delete(file.id)
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok' })
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: file.id })
  })
})
