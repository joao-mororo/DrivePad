import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import { UPLOAD_CHUNK_BYTES } from '@/services/google/driveClient'
import { FakeDrive } from '@/test/fakeDrive'
import { bigPng, createImageDevice, type ImageDevice } from '@/test/imageHarness'
import { png } from '@/test/images'
import { sha256Sync } from '@/test/sha256Sync'
import type { DriveUser } from '@/types/google'

/**
 * Sending images (docs/ARCHITECTURE.md §11.8): a new file per image, with an ID reserved beforehand, sent in parts.
 * Whatever is cut short, there is never a second file, and nothing is taken as sent before Drive's own SHA-256 says so.
 */

let drive: FakeDrive
let alice: DriveUser
let a: ImageDevice

const timeout = () => new DriveApiError('network', 0, 'timeout')

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  a = await createImageDevice(drive, alice)
  // The DrivePad folder is the sync of notes' to prepare.
  await a.prepareFolder()
})

afterEach(async () => {
  await a.close()
})

async function withImage(data = png()) {
  const asset = await a.addImage(data)
  await a.noteWith(asset.id)
  return asset
}

describe('sending an image', () => {
  it('creates one file in the folder of images, with the reserved ID and its SHA-256, and checks it', async () => {
    const asset = await withImage()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1, failed: 0 })

    const [file] = drive.assetFiles('alice')
    const folder = drive.assetsFolders('alice')
    expect(folder).toHaveLength(1)
    expect(file.parents).toEqual([folder[0].id])
    expect(file.id).toMatch(/^reserved/)
    expect(file.sha256Checksum).toBe(asset.sha256)
    expect(file.appProperties).toMatchObject({ drivepadAssetId: asset.id, drivepadSha256: asset.sha256 })
    expect(file.mimeType).toBe('image/png')
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: file.id, reservedDriveId: null, retryCount: 0 })
  })

  it('goes in parts of 2 MB', async () => {
    const asset = await withImage(bigPng(5 * 1024 * 1024))
    await a.syncImages()
    expect(drive.count('sendAssetChunk')).toBe(3)
    expect(drive.calls.filter((c) => c.method === 'sendAssetChunk').map((c) => c.args[1])).toEqual([0, UPLOAD_CHUNK_BYTES, 2 * UPLOAD_CHUNK_BYTES])
    expect(drive.assetFiles('alice')[0].sha256Checksum).toBe(asset.sha256)
  })

  it('a part that is cut off: Drive is asked how far it got, and the upload goes on from there', async () => {
    const asset = await withImage(bigPng(5 * 1024 * 1024))
    // The second part arrives, and its answer does not; the third does not arrive at all.
    drive.onCall = (method) => {
      if (method !== 'sendAssetChunk') return
      if (drive.count('sendAssetChunk') === 2) drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
      if (drive.count('sendAssetChunk') === 3) drive.failNext('sendAssetChunk', timeout())
    }
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.count('askAssetUpload')).toBe(2)
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(drive.calls.filter((c) => c.method === 'sendAssetChunk').map((c) => c.args[1])).toEqual([0, UPLOAD_CHUNK_BYTES, 2 * UPLOAD_CHUNK_BYTES, 2 * UPLOAD_CHUNK_BYTES])
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(drive.assetFiles('alice')[0].sha256Checksum).toBe(asset.sha256)
  })

  it('stopped halfway (the network is gone): waits, keeps the reserved ID, and the next attempt makes no second file', async () => {
    const asset = await withImage(bigPng(3 * 1024 * 1024))
    drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
    drive.failNext('askAssetUpload', timeout())
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    const waiting = await a.record(asset.id)
    expect(waiting).toMatchObject({ status: 'pending', lastError: 'network', retryCount: 1 })
    expect(waiting?.reservedDriveId).toMatch(/^reserved/)
    expect(drive.assetFiles('alice')).toHaveLength(0)

    // The tab is still open: the same upload goes on (assetSync.resume.test.ts has the tab closed).
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(drive.count('askAssetUpload')).toBe(2)
    expect(drive.count('generateIds')).toBe(2) // one for the folder, one for the image
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(drive.assetFiles('alice')[0].id).toBe(waiting?.reservedDriveId)
  })

  it('the answer to the last part is lost: the reserved ID is looked at first, and nothing is sent again', async () => {
    const asset = await withImage()
    drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
    drive.failNext('askAssetUpload', timeout())
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect((await a.record(asset.id))?.status).toBe('pending')

    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok' })
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('alice')[0].id })
  })

  it('an upload address that stopped working: the reserved ID is looked at, and the upload starts again with it', async () => {
    const asset = await withImage(bigPng(3 * 1024 * 1024))
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 1) drive.expireSessions()
    }
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.count('startAssetUpload')).toBe(2)
    expect(drive.count('getAssetFile')).toBeGreaterThanOrEqual(2)
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(drive.assetFiles('alice')[0].sha256Checksum).toBe(asset.sha256)
  })

  it('a file already under the reserved ID, but with other bytes: it stays as it is, it is recorded, and another ID is used', async () => {
    const asset = await withImage()
    const [reserved] = await drive.client(async () => 'token:alice').generateIds(1)
    await a.syncImages() // creates the folder; the image goes too
    const folderId = drive.assetsFolders('alice')[0].id
    // Start again from a reservation that somebody else's bytes ended up under.
    const other = png(4, 4, 9)
    await a.db.assetFiles.update([alice.permissionId, asset.id], { status: 'pending', driveFileId: null, reservedDriveId: reserved })
    for (const file of drive.assetFiles('alice')) drive.userDeleteForever(file.id)
    drive.addAssetFile('alice', folderId, { assetId: asset.id, bytes: other, id: reserved })

    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    const files = drive.assetFiles('alice')
    expect(files).toHaveLength(2)
    expect(files.find((f) => f.id === reserved)?.sha256Checksum).toBe(sha256Sync(other))
    const record = await a.record(asset.id)
    expect(record?.driveFileId).not.toBe(reserved)
    expect(files.find((f) => f.id === record?.driveFileId)?.sha256Checksum).toBe(asset.sha256)
    expect(record?.mismatches).toEqual([expect.objectContaining({ driveFileId: reserved, kind: 'different', sha256: sha256Sync(other) })])
  })

  it('sent twice in a row: the second run finds nothing to do and makes no request', async () => {
    await withImage()
    await a.syncImages()
    const before = drive.calls.length
    expect(await a.syncImages()).toMatchObject({ status: 'idle' })
    expect(drive.calls.length).toBe(before)
    expect(drive.assetFiles('alice')).toHaveLength(1)
  })

  it('the same image in several notes is sent once', async () => {
    const asset = await withImage()
    await a.noteWith(asset.id)
    await a.noteWith(asset.id, asset.id)
    expect(await a.syncImages()).toMatchObject({ uploaded: 1 })
    expect(drive.assetFiles('alice')).toHaveLength(1)
  })

  it('an image only in a note that is not of this account, or in plain text, is not sent', async () => {
    const asset = await a.addImage()
    await a.notes.create({ format: 'markdown', content: `![](drivepad-asset:${asset.id})`, accountId: null })
    await a.notes.create({ format: 'text', content: `![](drivepad-asset:${asset.id})`, accountId: alice.permissionId })
    expect(await a.syncImages()).toMatchObject({ status: 'idle' })
    expect(drive.calls.filter((c) => c.method !== 'findAppFolders' && c.method !== 'createAppFolder' && c.method !== 'getFile')).toHaveLength(0)
  })

  it('damaged bytes on this device are never sent', async () => {
    const asset = await withImage()
    await a.db.assetBlobs.put({ id: asset.id, blob: new Blob([png(3, 2, 7)], { type: 'image/png' }) })
    expect(await a.syncImages()).toMatchObject({ status: 'error', failed: 1 })
    expect(await a.record(asset.id)).toMatchObject({ status: 'failed', lastError: 'local-damaged' })
    expect(drive.count('startAssetUpload')).toBe(0)
  })
})

describe('nothing to do means no request', () => {
  it('notes without images', async () => {
    await a.notes.create({ format: 'markdown', content: 'Sem imagens', accountId: alice.permissionId })
    const before = drive.calls.length
    expect(await a.syncImages({ audit: true })).toMatchObject({ status: 'idle', retryAt: null })
    expect(drive.calls.length).toBe(before)
  })

  it('an image waiting for its retry: no request before the time, and the time is told', async () => {
    const asset = await withImage()
    drive.failNext('getStorageQuota', timeout())
    await a.syncImages()
    const before = drive.calls.length
    const result = await a.syncImages()
    expect(result).toMatchObject({ status: 'idle' })
    expect(result.retryAt).toBe((await a.record(asset.id))?.nextAttemptAt)
    expect(drive.calls.length).toBe(before)
  })

  it('without the DrivePad folder ready, nothing is asked of Drive', async () => {
    await a.db.driveAccounts.update(alice.permissionId, { folderId: null })
    await withImage()
    const before = drive.calls.length
    expect(await a.syncImages()).toMatchObject({ status: 'idle' })
    expect(drive.calls.length).toBe(before)
  })
})

describe('space', () => {
  it('Drive with too little space left: the image waits, and some is always kept for notes', async () => {
    const asset = await withImage()
    drive.storageLimit = 10 * 1024 * 1024 + 10 // beyond the reserve, less than the image
    expect(await a.syncImages()).toMatchObject({ status: 'error', failed: 1 })
    expect(await a.record(asset.id)).toMatchObject({ status: 'pending', lastError: 'drive-quota' })
    expect(drive.count('startAssetUpload')).toBe(0)

    drive.storageLimit = null
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
  })

  it('Drive full at the last part: the image waits; the next images do not even try in the same run', async () => {
    const first = await withImage(png(3, 2, 1))
    const second = await withImage(png(3, 2, 2))
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk') drive.storageLimit = 1
    }
    expect(await a.syncImages()).toMatchObject({ status: 'error', failed: 2 })
    expect(drive.count('startAssetUpload')).toBe(1)
    for (const id of [first.id, second.id]) expect(await a.record(id)).toMatchObject({ status: 'pending', lastError: 'drive-quota' })
    expect(drive.assetFiles('alice')).toHaveLength(0)
  })
})

describe('authorization', () => {
  it('a token lost in the middle: stops, nothing is counted against the image, and it is sent after reauthorizing', async () => {
    const asset = await withImage()
    a.auth.expire()
    expect(await a.syncImages()).toMatchObject({ status: 'needs-auth', authReason: 'no-token' })
    expect(await a.record(asset.id)).toMatchObject({ status: 'pending', retryCount: 0 })

    a.auth.restore(alice)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
  })

  it('a token Google refuses during an upload: the upload stops, and is not left as "uploading"', async () => {
    const asset = await withImage()
    drive.failNext('sendAssetChunk', new DriveApiError('auth', 401, 'Invalid Credentials', 'authError'))
    expect(await a.syncImages()).toMatchObject({ status: 'needs-auth' })
    expect(await a.record(asset.id)).toMatchObject({ status: 'pending', retryCount: 0 })
  })
})
