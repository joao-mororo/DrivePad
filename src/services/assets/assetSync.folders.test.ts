import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UNSEEN_MS } from '@/services/google/driveClient'
import { FakeDrive } from '@/test/fakeDrive'
import { createImageDevice, type ImageDevice } from '@/test/imageHarness'
import { png } from '@/test/images'
import type { DriveUser } from '@/types/google'

/**
 * Two folders of images in one DrivePad folder (two devices created one each at the same time). They are not
 * merged: the oldest gets new images, and the files of all are looked at. No image may look missing, be sent
 * twice, or be moved for nothing because of it (docs/ARCHITECTURE.md §11.8).
 */

let drive: FakeDrive
let alice: DriveUser
/** Sent the images. */
let a: ImageDevice
/** Brings them. */
let b: ImageDevice

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  a = await createImageDevice(drive, alice)
  b = await createImageDevice(drive, alice)
  await a.prepareFolder()
})

afterEach(async () => {
  drive.onCall = null
  await a.close()
  await b.close()
})

const api = () => drive.client(async () => 'token:alice')
const rootId = async () => (await a.db.driveAccounts.get('alice'))!.folderId!

/** A second folder of images, newer than the first, as another device would have made it. */
async function secondFolder() {
  const [id] = await api().generateIds(1)
  await api().createAssetsFolder(await rootId(), id)
  return id
}

/** An image sent by A into the folder it uses, and the note with it. */
async function sentByA(shade = 0) {
  const asset = await a.addImage(png(1, 1, shade))
  await a.noteWith(asset.id)
  await a.sync()
  expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
  return asset
}

/** Moves an image's file into another folder, as if it had been sent there. */
function moveFile(assetId: string, folderId: string) {
  const [file] = drive.assetFiles('alice', assetId)
  drive.userMove(file.id, folderId)
  return file
}

describe('two folders of images', () => {
  it('an image in the newer one is brought from there: not moved, not taken as missing, no third folder', async () => {
    const asset = await sentByA()
    const [first] = drive.assetsFolders('alice')
    const second = await secondFolder()
    const file = moveFile(asset.id, second)

    await b.sync()
    expect(await b.syncImages()).toMatchObject({ status: 'ok', downloaded: 1, restored: 0 })
    expect(await b.assets.exists(asset.id)).toBe(true)
    expect(await b.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: file.id })
    expect(drive.mustGet(file.id).parents).toEqual([second])
    expect(drive.count('restoreAssetFile')).toBe(0)
    expect(drive.assetsFolders('alice').map((f) => f.id).sort()).toEqual([first.id, second].sort())
    // B uses the oldest, as A does.
    expect((await b.db.driveAccounts.get('alice'))?.assetsFolder?.folderId).toBe(first.id)
  })

  it('records lost on the device that has the image: rebuilt from both folders, nothing sent again', async () => {
    const asset = await sentByA()
    const second = await secondFolder()
    const file = moveFile(asset.id, second)
    await a.db.assetFiles.clear()

    const sent = drive.count('startAssetUpload')
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 0 })
    expect(drive.count('startAssetUpload')).toBe(sent)
    expect(drive.assetFiles('alice', asset.id)).toHaveLength(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: file.id })
  })

  it('the daily look finds the image in the newer one: not sent again', async () => {
    const asset = await sentByA()
    const second = await secondFolder()
    moveFile(asset.id, second)
    a.advance(24 * 60 * 60_000)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 0 })
    expect(drive.assetFiles('alice', asset.id)).toHaveLength(1)
  })

  it('a device that never knew either finds both, and creates none', async () => {
    const asset = await sentByA()
    const second = await secondFolder()
    moveFile(asset.id, second)
    const folders = drive.count('createAssetsFolder')
    await b.sync()
    await b.syncImages()
    // Reconnecting, and losing what the device knew of the folders, changes nothing.
    await b.signIn(alice)
    await b.db.driveAccounts.update('alice', { assetsFolder: undefined })
    await b.expireImageBackoff()
    await b.syncImages()
    expect(drive.count('createAssetsFolder')).toBe(folders)
    expect(await b.assets.exists(asset.id)).toBe(true)
  })

  it('the one in use goes to the trash: the other is used, no new folder, and images in the trashed one are brought back into it', async () => {
    const asset = await sentByA()
    const [first] = drive.assetsFolders('alice')
    const second = await secondFolder()
    drive.userTrash(first.id)
    const folders = drive.count('createAssetsFolder')

    await b.sync()
    expect(await b.syncImages()).toMatchObject({ status: 'ok', downloaded: 1, restored: 1 })
    expect(drive.count('createAssetsFolder')).toBe(folders)
    expect(drive.assetFiles('alice', asset.id)[0].parents).toEqual([second])
    expect((await b.db.driveAccounts.get('alice'))?.assetsFolder?.folderId).toBe(second)

    // A's new images go there too.
    const next = await a.addImage(png(1, 1, 9))
    await a.noteWith(next.id)
    await a.syncImages()
    expect(drive.assetFiles('alice', next.id)[0].parents).toEqual([second])
  })

  it('its own just created and not shown yet, and another one shown: the images in the other are not missed', async () => {
    // B made a folder of images and sent an image into it.
    await b.sync()
    const asset = await b.addImage(png(1, 1, 4))
    await b.noteWith(asset.id)
    await b.sync()
    expect(await b.syncImages()).toMatchObject({ uploaded: 1 })
    const [ofB] = drive.assetsFolders('alice')

    // A looked before Drive listed it, and made its own, which Drive does not show yet either.
    await a.sync()
    drive.lagging.add(ofB.id)
    drive.hideNew = true
    await a.syncImages()
    drive.hideNew = false
    expect(drive.assetsFolders('alice')).toHaveLength(2)
    expect(await a.assets.exists(asset.id)).toBe(false)

    // B's is listed now; A's still is not.
    drive.lagging.delete(ofB.id)
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', downloaded: 1 })
    expect(await a.assets.exists(asset.id)).toBe(true)
    expect(drive.assetsFolders('alice')).toHaveLength(2)
    expect(drive.assetFiles('alice', asset.id)).toHaveLength(1)
  })

  it('its own never shown for a day, and another one shown: the other is used, no error and no new folder', async () => {
    await b.sync()
    const asset = await b.addImage(png(1, 1, 5))
    await b.noteWith(asset.id)
    await b.sync()
    await b.syncImages()
    const [ofB] = drive.assetsFolders('alice')
    await a.sync()
    drive.lagging.add(ofB.id)
    drive.hideNew = true
    await a.syncImages()
    drive.hideNew = false
    const [ofA] = drive.assetsFolders('alice').filter((f) => f.id !== ofB.id)
    drive.lagging.delete(ofB.id)

    a.advance(UNSEEN_MS)
    await a.expireImageBackoff()
    const mine = await a.addImage(png(1, 1, 6))
    await a.noteWith(mine.id)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1, downloaded: 1 })
    expect((await a.db.driveAccounts.get('alice'))?.assetsFolder).toMatchObject({ folderId: ofB.id, lostIds: [ofA.id] })
    expect(drive.assetFiles('alice', mine.id)[0].parents).toEqual([ofB.id])
    expect(drive.assetsFolders('alice')).toHaveLength(2)
  })
})
