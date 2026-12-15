import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'
import { md5 } from '@/utils/md5'

let drive: FakeDrive
let alice: DriveUser
const devices: Device[] = []
const device = async (user: DriveUser | null = alice) => {
  const d = await createDevice(drive, user)
  devices.push(d)
  return d
}

beforeEach(() => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
})
afterEach(async () => {
  await Promise.all(devices.splice(0).map((d) => d.close()))
})

describe('first sync', () => {
  it('uploads linked notes as .txt files in the account folder and records the base', async () => {
    const laptop = await device()
    const note = await laptop.notes.create({ title: 'Compras', content: 'pão\nleite', accountId: 'alice', format: 'text' })

    const result = await laptop.sync()
    expect(result).toMatchObject({ status: 'ok', uploaded: 1, conflicts: 0 })

    const [folder] = drive.appFolders('alice')
    const file = drive.noteFile(note.id)!
    expect(file).toMatchObject({ name: 'Compras.txt', mimeType: 'text/plain', parents: [folder.id], content: 'pão\nleite' })
    expect(await laptop.note(note.id)).toMatchObject({
      driveFileId: file.id,
      syncStatus: 'synced',
      syncedVersion: 1,
      remoteMd5: md5('pão\nleite'),
      remoteName: 'Compras.txt',
      syncedTitle: 'Compras',
      syncedContentHash: md5('pão\nleite'),
    })
    expect(await laptop.queue()).toEqual([])
  })

  it('never uploads local-only notes', async () => {
    const laptop = await device()
    await laptop.notes.create({ title: 'Diário', content: 'privado' })
    await laptop.sync()
    expect(drive.noteFiles('alice', { includeTrashed: true })).toHaveLength(0)
  })

  it('a second run with nothing new makes no writes and no downloads', async () => {
    const laptop = await device()
    await laptop.notes.create({ content: 'x', accountId: 'alice' })
    await laptop.sync()
    const before = drive.calls.length
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 0, downloaded: 0 })
    const methods = drive.calls.slice(before).map((c) => c.method)
    expect(methods).not.toContain('downloadContent')
    expect(methods).not.toContain('updateNoteFile')
    expect(methods).not.toContain('createNoteFile')
  })
})

describe('two devices', () => {
  it('propagates creation, edits and renames both ways', async () => {
    const laptop = await device()
    const phone = await device()
    const note = await laptop.notes.create({ title: 'Ideias', content: 'v1', accountId: 'alice', format: 'text' })
    await laptop.sync()

    expect(await phone.sync()).toMatchObject({ downloaded: 1 })
    expect(await phone.note(note.id)).toMatchObject({ title: 'Ideias', content: 'v1', accountId: 'alice', syncStatus: 'synced' })

    await phone.notes.updateContent(note.id, 'v2 do celular')
    await phone.notes.rename(note.id, 'Ideias novas')
    await phone.sync()
    expect(drive.noteFile(note.id)).toMatchObject({ name: 'Ideias novas.txt', content: 'v2 do celular' })

    expect(await laptop.sync()).toMatchObject({ downloaded: 1, conflicts: 0 })
    expect(await laptop.note(note.id)).toMatchObject({ title: 'Ideias novas', content: 'v2 do celular', syncStatus: 'synced' })
  })

  it('does not download again a file whose content did not change (rename only)', async () => {
    const laptop = await device()
    const phone = await device()
    const note = await laptop.notes.create({ title: 'A', content: 'texto', accountId: 'alice' })
    await laptop.sync()
    await phone.sync()
    await phone.notes.rename(note.id, 'B')
    await phone.sync()

    const before = drive.count('downloadContent')
    await laptop.sync()
    expect(drive.count('downloadContent')).toBe(before)
    expect((await laptop.note(note.id))?.title).toBe('B')
  })
})

describe('offline changes and recovery', () => {
  it('keeps the queue through a network failure and uploads the latest text when back', async () => {
    const laptop = await device()
    const note = await laptop.notes.create({ content: 'a', accountId: 'alice' })
    await laptop.sync()

    await laptop.notes.updateContent(note.id, 'ab')
    drive.failNext('updateNoteFile', new DriveApiError('network', 0, 'offline'))
    const offline = await laptop.sync()
    expect(offline).toMatchObject({ status: 'offline', failed: 1 })
    expect(offline.retryAt).toBeGreaterThan(0)
    const [item] = await laptop.queue()
    expect(item).toMatchObject({ status: 'failed', retryCount: 1, lastError: 'offline' })

    await laptop.notes.updateContent(note.id, 'abc') // more offline typing
    await laptop.expireBackoff()
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.noteFile(note.id)?.content).toBe('abc')
    expect(await laptop.queue()).toEqual([])
  })

  it('respects the backoff: a failed item is not retried before its time', async () => {
    const laptop = await device()
    await laptop.notes.create({ content: 'a', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('server', 503, 'backendError'))
    await laptop.sync()
    const creates = drive.count('createNoteFile')
    await laptop.sync()
    expect(drive.count('createNoteFile')).toBe(creates)
  })

  it('a non-retryable error on one note does not block the others', async () => {
    const laptop = await device()
    await laptop.notes.create({ title: 'A', content: 'a', accountId: 'alice' })
    await laptop.notes.create({ title: 'B', content: 'b', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('unknown', 400, 'badRequest'))
    const result = await laptop.sync()
    expect(result).toMatchObject({ status: 'error', uploaded: 1, failed: 1 })
    expect(drive.noteFiles('alice')).toHaveLength(1)
  })

  it('resumes after a create whose response was lost, without a duplicate file', async () => {
    const laptop = await device()
    const note = await laptop.notes.create({ content: 'uma vez só', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('network', 0, 'timeout'), { afterApply: true })
    await laptop.sync()
    expect((await laptop.note(note.id))?.driveFileId).toBeNull() // we never got the ID

    await laptop.expireBackoff()
    expect(await laptop.sync()).toMatchObject({ status: 'ok', conflicts: 0 })
    expect(drive.noteFiles('alice', { includeTrashed: true })).toHaveLength(1)
    expect((await laptop.note(note.id))?.driveFileId).toBe(drive.noteFile(note.id)!.id)
  })

  it('resumes after an update whose response was lost, without a false conflict', async () => {
    const laptop = await device()
    const note = await laptop.notes.create({ content: 'v1', accountId: 'alice' })
    await laptop.sync()
    await laptop.notes.updateContent(note.id, 'v2')
    drive.failNext('updateNoteFile', new DriveApiError('network', 0, 'timeout'), { afterApply: true })
    await laptop.sync()

    await laptop.expireBackoff()
    expect(await laptop.sync()).toMatchObject({ status: 'ok', conflicts: 0 })
    expect(await laptop.note(note.id)).toMatchObject({ syncStatus: 'synced', remoteMd5: md5('v2') })
  })

  it('recovers an operation left "processing" by a closed tab', async () => {
    const laptop = await device()
    const note = await laptop.notes.create({ content: 'x', accountId: 'alice' })
    await laptop.db.syncQueue.toCollection().modify({ status: 'processing' })
    expect(await laptop.sync()).toMatchObject({ uploaded: 1 })
    expect(drive.noteFile(note.id)).toBeDefined()
  })

  it('a change typed while its upload is in flight stays queued for the next run', async () => {
    const laptop = await device()
    const note = await laptop.notes.create({ content: 'v1', accountId: 'alice' })
    // The user types while the create request is in flight.
    drive.onCall = async (method) => {
      if (method !== 'createNoteFile') return
      drive.onCall = null
      await laptop.notes.updateContent(note.id, 'v2')
    }
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.noteFile(note.id)?.content).toBe('v1') // what was sent
    expect(await laptop.note(note.id)).toMatchObject({ content: 'v2', syncStatus: 'pending', syncedVersion: 1 })
    expect(await laptop.queue()).toMatchObject([{ status: 'pending', operation: 'upsert' }])

    await laptop.sync()
    expect(drive.noteFile(note.id)?.content).toBe('v2')
    expect(await laptop.note(note.id)).toMatchObject({ content: 'v2', syncStatus: 'synced' })
  })

  it('stops cleanly when the account is disconnected mid-run, leaving the rest queued', async () => {
    const laptop = await device()
    for (const t of ['A', 'B', 'C']) await laptop.notes.create({ title: t, content: t, accountId: 'alice' })
    const result = await laptop.sync(() => drive.count('createNoteFile') < 1)
    expect(result.status).toBe('cancelled')
    const queue = await laptop.queue()
    expect(queue.length).toBe(2)
    expect(queue.every((i) => i.status === 'pending')).toBe(true)
  })
})
