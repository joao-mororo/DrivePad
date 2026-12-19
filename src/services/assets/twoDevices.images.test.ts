import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { imageReference, storeImages } from '@/features/assets/insertImages'
import { DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { bigPng, createImageDevice, withImages, type ImageDevice } from '@/test/imageHarness'
import { png } from '@/test/images'
import { sha256Sync } from '@/test/sha256Sync'

/**
 * Images between two devices of one account, end to end: inserted as the editor does (`storeImages`, then the
 * reference in the note), then both syncs, notes and images, as the app runs them (docs/ARCHITECTURE.md §11.8–11.10).
 */

let drive: FakeDrive
let a: ImageDevice
let b: ImageDevice
const timeout = () => new DriveApiError('network', 0, 'timeout')

beforeEach(async () => {
  drive = new FakeDrive()
  const alice = drive.addUser('alice')
  a = await createImageDevice(drive, alice)
  b = await createImageDevice(drive, alice)
  await a.prepareFolder()
})
afterEach(async () => {
  await a.close()
  await b.close()
})

/** What the editor does: the image stored, then its reference written in the note. */
async function insert(device: ImageDevice, noteId: string, data = png(), name = 'foto.png') {
  const { assets, refused } = await storeImages([new File([data], name)], { repository: device.assets })
  expect(refused).toEqual([])
  const note = (await device.note(noteId))!
  await device.notes.updateContent(noteId, `${note.content}\n${imageReference(assets[0].id)}\n`)
  return assets[0]
}
/** A full round, as the app does after each change: notes, then images. */
async function round(device: ImageDevice) {
  await device.sync()
  return device.syncImages()
}
const bytesOn = async (device: ImageDevice, id: string) => new Uint8Array(await (await device.assets.getBlob(id))!.arrayBuffer())

describe('two devices, one account', () => {
  it('1. inserted on A, shown on B: the same bytes, checked', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Viagem', accountId: a.accountId })
    const asset = await insert(a, note.id, png(3, 2, 9))
    expect(await round(a)).toMatchObject({ uploaded: 1 })
    expect(await round(b)).toMatchObject({ downloaded: 1 })
    expect((await b.note(note.id))!.content).toContain(asset.id)
    expect(sha256Sync(await bytesOn(b, asset.id))).toBe(asset.sha256)
    expect(await b.assets.check(asset.id)).toBe('ok')
  })

  it('2. inserted while A is offline: kept on A, and sent once the connection is back', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Offline', accountId: a.accountId })
    const asset = await insert(a, note.id)
    drive.failNext('generateIds', timeout())
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    expect(await a.assets.check(asset.id)).toBe('ok')
    expect(drive.assetFiles('alice')).toHaveLength(0)
    // Back online.
    await a.expireImageBackoff()
    expect(await round(a)).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(await round(b)).toMatchObject({ downloaded: 1 })
    expect(await b.assets.check(asset.id)).toBe('ok')
  })

  it('3. the text of a note with images edited on B: the text goes to A, the images stay, nothing is sent again', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Antes', accountId: a.accountId })
    const asset = await insert(a, note.id)
    await round(a)
    await round(b)
    const onB = (await b.note(note.id))!.content
    await b.notes.updateContent(note.id, onB.replace('Antes', 'Antes, editado em B'))
    await round(b)
    await round(a)
    const onA = (await a.note(note.id))!.content
    expect(onA).toBe(onB.replace('Antes', 'Antes, editado em B'))
    expect(onA).toContain(imageReference(asset.id))
    expect(drive.count('startAssetUpload')).toBe(1)
    expect(drive.assetFiles('alice')).toHaveLength(1)
  })

  it('4. an image removed on A: gone from the note on B, kept on both devices and in Drive (no automatic cleanup)', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Duas', accountId: a.accountId })
    const kept = await insert(a, note.id, png(3, 2, 1), 'fica.png')
    const removed = await insert(a, note.id, png(3, 2, 2), 'sai.png')
    await round(a)
    await round(b)
    const content = (await a.note(note.id))!.content
    await a.notes.updateContent(note.id, content.replace(`${imageReference(removed.id)}\n`, ''))
    await round(a)
    await round(b)
    const onB = (await b.note(note.id))!.content
    expect(onB).not.toContain(removed.id)
    expect(onB).toContain(kept.id)
    expect(await b.assets.check(removed.id)).toBe('ok')
    expect(await a.assets.check(removed.id)).toBe('ok')
    expect(drive.assetFiles('alice').map((f) => f.trashed ?? false)).toEqual([false, false])
  })

  it('5. a note moved to a folder: its images keep working on both devices, nothing sent again', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Mover', accountId: a.accountId })
    const asset = await insert(a, note.id)
    await round(a)
    await round(b)
    const folder = await a.folder('Viagens')
    expect((await a.notes.move(note.id, folder)).ok).toBe(true)
    await round(a)
    await round(b)
    expect(await b.tree()).toEqual(['Viagens /', 'Viagens / Sem título'])
    expect((await b.note(note.id))!.content).toContain(asset.id)
    expect(await b.assets.check(asset.id)).toBe('ok')
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced' })
    expect(drive.count('startAssetUpload')).toBe(1)
  })

  it('6. the app closed during an upload and opened again: one file in Drive, B gets the right bytes', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Grande', accountId: a.accountId })
    const asset = await insert(a, note.id, bigPng(5 * 1024 * 1024), 'grande.png')
    await a.sync()
    drive.onCall = (method) => {
      if (method === 'sendAssetChunk' && drive.count('sendAssetChunk') === 2) {
        drive.failNext('sendAssetChunk', timeout())
        drive.failNext('askAssetUpload', timeout())
        drive.onCall = null
      }
    }
    await a.syncImages()
    await a.db.assetFiles.update(['alice', asset.id], { status: 'uploading' })
    // Closed, and opened again: a new engine on the same database.
    withImages(a, drive)
    await a.expireImageBackoff()
    expect(await a.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(await round(b)).toMatchObject({ downloaded: 1 })
    expect(sha256Sync(await bytesOn(b, asset.id))).toBe(asset.sha256)
  })

  it('7. reloaded with images waiting: the next start sends them, once', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Pendentes', accountId: a.accountId })
    const first = await insert(a, note.id, png(3, 2, 3), 'a.png')
    const second = await insert(a, note.id, png(3, 2, 4), 'b.png')
    // Reloaded before any image run.
    withImages(a, drive)
    expect(await round(a)).toMatchObject({ uploaded: 2 })
    expect(await round(a)).toMatchObject({ uploaded: 0 })
    expect(drive.assetFiles('alice').map((f) => f.sha256Checksum).sort()).toEqual([first.sha256, second.sha256].sort())
  })

  it('8. the answer to the upload lost: the file is found, and never sent twice', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Perdida', accountId: a.accountId })
    const asset = await insert(a, note.id)
    await a.sync()
    drive.failNext('sendAssetChunk', timeout(), { afterApply: true })
    drive.failNext('askAssetUpload', timeout())
    expect(await a.syncImages()).toMatchObject({ status: 'offline' })
    await a.expireImageBackoff()
    await a.syncImages()
    expect(await a.record(asset.id)).toMatchObject({ status: 'synced' })
    expect(drive.assetFiles('alice')).toHaveLength(1)
    expect(drive.count('startAssetUpload')).toBe(1)
  })

  it('9. an image upload that hangs, or fails, never holds the text back', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Texto primeiro', accountId: a.accountId })
    await insert(a, note.id)
    let release!: () => void
    const stuck = new Promise<void>((resolve) => (release = resolve))
    drive.onCall = async (method) => {
      if (method === 'startAssetUpload') await stuck
    }
    const images = a.syncImages()
    // While the image is stuck: text goes both ways, edits included.
    await a.sync()
    await b.sync()
    expect((await b.note(note.id))!.content).toContain('Texto primeiro')
    await b.notes.updateContent(note.id, `${(await b.note(note.id))!.content}mais texto`)
    await b.sync()
    await a.sync()
    expect((await a.note(note.id))!.content).toContain('mais texto')
    expect(drive.assetFiles('alice')).toHaveLength(0)
    release()
    drive.onCall = null
    expect(await images).toMatchObject({ uploaded: 1 })

    // Failing, now: the text still goes.
    const other = await a.notes.create({ format: 'markdown', content: 'Outra', accountId: a.accountId })
    await insert(a, other.id, png(3, 2, 7))
    for (let i = 0; i < 3; i++) drive.failNext('startAssetUpload', new DriveApiError('server', 503, 'unavailable'))
    const [, failed] = await Promise.all([a.sync(), a.syncImages()])
    expect(failed.uploaded).toBe(0)
    await b.sync()
    expect((await b.note(other.id))!.content).toContain('Outra')
  })

  it('10. once brought, images stay available offline', async () => {
    const note = await a.notes.create({ format: 'markdown', content: 'Offline depois', accountId: a.accountId })
    const asset = await insert(a, note.id)
    await round(a)
    await round(b)
    // B is offline from now on: every request fails.
    drive.onCall = (method) => drive.failNext(method as never, timeout())
    await b.expireImageBackoff()
    await b.syncImages().catch(() => {})
    drive.onCall = null
    expect(await b.assets.check(asset.id)).toBe('ok')
    expect(sha256Sync(await bytesOn(b, asset.id))).toBe(asset.sha256)
    expect(await b.record(asset.id)).toMatchObject({ status: 'synced' })
  })
})
