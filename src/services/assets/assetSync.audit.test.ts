import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AUDIT_MS } from '@/services/assets/assetSyncEngine'
import { FakeDrive } from '@/test/fakeDrive'
import { createImageDevice, type ImageDevice } from '@/test/imageHarness'
import { png } from '@/test/images'
import type { DriveUser } from '@/types/google'

/**
 * Images deleted in Drive while this device has them (docs/ARCHITECTURE.md §11.8). Noticed by a look at the files
 * of images that depends on nothing but images: once a day at most, or in any run that lists them anyway. With
 * no image of this device in Drive, it never happens.
 */

let drive: FakeDrive
let alice: DriveUser
let a: ImageDevice

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  a = await createImageDevice(drive, alice)
  await a.prepareFolder()
})

afterEach(async () => {
  await a.close()
})

async function sent(shade = 0) {
  const asset = await a.addImage(png(1, 1, shade))
  await a.noteWith(asset.id)
  expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
  return asset
}

describe('an image deleted in Drive', () => {
  it('no note is created, changed or moved: still noticed within a day, and sent again', async () => {
    const asset = await sent()
    drive.userDeleteForever(drive.assetFiles('alice')[0].id)

    // Nothing is due yet: no request, and the time of the next look is told.
    const before = drive.calls.length
    const idle = await a.syncImages()
    expect(idle).toMatchObject({ status: 'idle' })
    expect(drive.calls.length).toBe(before)
    expect(idle.retryAt).not.toBeNull()

    a.advance(AUDIT_MS)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced', driveFileId: drive.assetFiles('alice')[0].id })
  })

  it('the time told is a day after the last look', async () => {
    await sent()
    const { checkedAt } = (await a.assetStore.folder('alice'))!
    const idle = await a.syncImages()
    expect(idle.retryAt).toBe(checkedAt! + AUDIT_MS)
  })

  it('a run that lists the files anyway notices it at once, and runs like that cannot put the look off forever', async () => {
    const first = await sent(1)
    drive.userDeleteForever(drive.assetFiles('alice', first.id)[0].id)
    // Another image a few hours later: the run lists the files of images, and sends the deleted one too.
    a.advance(AUDIT_MS / 3)
    const second = await a.addImage(png(1, 1, 2))
    await a.noteWith(second.id)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 2 })
    // More like it never put the look off: the file is there.
    for (let i = 3; i <= 5; i++) {
      a.advance(AUDIT_MS / 3)
      await sent(i)
    }
    expect(drive.assetFiles('alice', first.id)).toHaveLength(1)
    expect((await a.record(first.id))?.status).toBe('synced')
  })

  it('a file sent a moment ago that the listing does not show yet is not sent again', async () => {
    const first = await sent(1)
    const [file] = drive.assetFiles('alice', first.id)
    drive.lagging.add(file.id)
    a.advance(AUDIT_MS)
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 0 })
    expect(drive.assetFiles('alice', first.id)).toHaveLength(1)
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(await a.record(first.id)).toMatchObject({ status: 'synced', driveFileId: file.id })
  })

  it('no image of this device in Drive: never looked at, and no time told', async () => {
    await a.noteWith()
    a.advance(10 * AUDIT_MS)
    const before = drive.calls.length
    expect(await a.syncImages()).toMatchObject({ status: 'idle', retryAt: null })
    expect(drive.calls.length).toBe(before)
  })

  it('the look is one listing: no request per image', async () => {
    for (let i = 1; i <= 5; i++) await sent(i)
    a.advance(AUDIT_MS)
    const before = drive.calls.length
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 0 })
    const made = drive.calls.slice(before).map((c) => c.method)
    expect(made.filter((m) => m === 'getAssetFile')).toHaveLength(1) // the folder of images
    expect(made.filter((m) => m === 'listAssetFiles')).toHaveLength(2) // the DrivePad folder, then the images
    expect(made).toHaveLength(3)
  })
})
