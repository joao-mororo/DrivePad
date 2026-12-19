import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppFolderService } from '@/services/google/appFolder'
import { ASSETS_FOLDER_MARKER, FOLDER_MIME_TYPE, isAssetsFolder } from '@/services/google/driveClient'
import { DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'

/**
 * Drive confirmed that it created a file, but does not show it yet, by search or by ID. The 404 is the same
 * as for a file deleted forever, so until the file is shown once it means nothing (docs/ARCHITECTURE.md §8.4).
 */

const HOUR = 60 * 60_000

let drive: FakeDrive
let alice: DriveUser
let a: Device
let b: Device

const retry = async (d: Device) => {
  await d.expireBackoff()
  return d.sync()
}
/** A note sent and confirmed, whose file nobody can see. */
async function unseenNote(folderId: string | null = null) {
  drive.hideNew = true
  const { id } = await a.notes.create({ title: 'Nota', content: 'texto', accountId: 'alice' })
  if (folderId) await a.notes.move(id, folderId)
  expect(await a.sync()).toMatchObject({ status: 'ok', uploaded: 1 })
  return id
}
const show = () => {
  drive.hideNew = false
  drive.unseen.clear()
}
const files = () => drive.noteFiles('alice', { includeTrashed: true })

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  a = await createDevice(drive, alice)
  b = await createDevice(drive, alice)
  await a.prepareFolder()
})
afterEach(async () => {
  await Promise.all([a, b].map((d) => d.close()))
  vi.restoreAllMocks()
})

describe('a new note whose file is not shown yet', () => {
  it('stays as it is, with its reserved ID and what was sent, and settles when the file is shown', async () => {
    const id = await unseenNote()
    const [file] = files()
    for (let i = 0; i < 4; i++) expect(await a.sync()).toMatchObject({ status: 'ok', deleted: 0, conflicts: 0, uploaded: 0 })
    const waiting = await a.note(id)
    expect(waiting).toMatchObject({ deletedAt: null, conflict: null, content: 'texto', syncStatus: 'synced', driveFileId: file.id, reservedDriveId: file.id })
    expect(waiting?.unconfirmed).toHaveLength(1)
    expect(await a.revisions(id)).toEqual([])

    show()
    await a.sync()
    const settled = await a.note(id)
    expect(settled).toMatchObject({ deletedAt: null, conflict: null, syncStatus: 'synced', driveFileId: file.id })
    for (const field of ['unseen', 'unconfirmed', 'reservedDriveId'] as const) expect(settled?.[field]).toBeUndefined()
    expect(files()).toHaveLength(1)
  })

  it('is asked for again after longer and longer waits, and the scheduler is told when', async () => {
    const id = await unseenNote()
    const fileId = files()[0].id
    const asked = () => drive.calls.filter((c) => c.method === 'getFile' && c.args[0] === fileId).length
    const waits: number[] = []
    for (let i = 0; i < 5; i++) {
      const before = asked()
      const { retryAt } = await a.sync()
      expect(asked()).toBe(before + 1)
      const { unseen } = (await a.note(id))!
      expect(retryAt).toBe(unseen!.nextCheckAt)
      waits.push(unseen!.nextCheckAt)
      // Too early: not asked for, and the time stays.
      expect(await a.sync()).toMatchObject({ retryAt })
      expect(asked()).toBe(before + 1)
      while (a.now() < retryAt!);
    }
    const gaps = waits.slice(1).map((t, i) => t - waits[i])
    expect(gaps).toEqual([...gaps].sort((x, y) => x - y))
    expect(gaps.at(-1)).toBeGreaterThan(gaps[0] * 2)
  })

  it('edited meanwhile, several times: waits, with no conflict and no second file, and then the last text is sent', async () => {
    const id = await unseenNote()
    for (const text of ['texto 2', 'texto 3', 'texto 4']) {
      await a.notes.updateContent(id, text)
      expect(await retry(a)).toMatchObject({ status: 'ok', conflicts: 0, uploaded: 0, failed: 0 })
      expect(await a.note(id)).toMatchObject({ content: text, conflict: null, syncStatus: 'pending' })
    }
    expect(await a.queue()).toHaveLength(1)
    show()
    expect(await retry(a)).toMatchObject({ uploaded: 1, conflicts: 0 })
    await b.sync()
    for (const d of [a, b]) expect(await d.note(id)).toMatchObject({ content: 'texto 4', conflict: null, syncStatus: 'synced' })
    expect(files()).toHaveLength(1)
    expect(await a.revisions(id)).toEqual([])
  })

  it('deleted meanwhile: the deletion waits, and the note does not come back', async () => {
    const id = await unseenNote()
    await a.notes.remove(id)
    await retry(a)
    expect(await a.queue()).toHaveLength(1)
    show()
    for (const d of [a, b, a]) await retry(d)
    expect(files().map((f) => f.trashed)).toEqual([true])
    expect((await a.note(id))?.deletedAt).not.toBeNull()
    expect(await a.queue()).toEqual([])
  })

  it('changed by another device before this one can see it: compared as usual once it is shown', async () => {
    const id = await unseenNote()
    const [file] = files()
    drive.userEdit(file.id, { content: 'do outro' })
    await a.sync()
    await a.notes.updateContent(id, 'daqui')
    await retry(a)
    show()
    expect(await retry(a)).toMatchObject({ conflicts: 1 })
    expect(await a.note(id)).toMatchObject({ content: 'daqui', conflict: { kind: 'modified', remoteContent: 'do outro' } })
    expect(file.content).toBe('do outro')
  })

  it('shown by the search before it is by its ID: enough', async () => {
    const id = await unseenNote()
    show()
    await a.sync()
    expect((await a.note(id))?.unseen).toBeUndefined()
  })

  it('the answer was lost too: the same ID is tried, and no second file is made', async () => {
    drive.hideNew = true
    const { id } = await a.notes.create({ title: 'Nota', content: 'texto', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('network', 0, 'timeout'), { afterApply: true })
    await a.sync()
    for (let i = 0; i < 4; i++) await retry(a)
    expect(files()).toHaveLength(1)
    expect(await a.note(id)).toMatchObject({ deletedAt: null, conflict: null, reservedDriveId: files()[0].id })
    show()
    expect(await retry(a)).toMatchObject({ status: 'ok', conflicts: 0 })
    expect(await a.note(id)).toMatchObject({ syncStatus: 'synced', driveFileId: files()[0].id })
    expect(files()).toHaveLength(1)
  })

  it('checking whether it is shown fails: the upload still counts as done', async () => {
    const { id } = await a.notes.create({ title: 'Nota', content: 'texto', accountId: 'alice' })
    drive.onCall = (method) => {
      if (method !== 'createNoteFile') return
      drive.onCall = null
      drive.failNext('getFile', new DriveApiError('network', 0, 'reset'))
    }
    expect(await a.sync()).toMatchObject({ status: 'ok', uploaded: 1, failed: 0 })
    expect(await a.sync()).toMatchObject({ status: 'ok', uploaded: 0 })
    expect((await a.note(id))?.unseen).toBeUndefined()
    expect(files()).toHaveLength(1)
  })

  it('never shown in a whole day: only then taken as deleted, with a copy of the text', async () => {
    const id = await unseenNote()
    await a.sync()
    const { unseen } = (await a.note(id))!
    await a.db.notes.update(id, { unseen: { ...unseen!, since: unseen!.since - 23 * HOUR, nextCheckAt: 0 } })
    expect(await a.sync()).toMatchObject({ deleted: 0 })
    await a.db.notes.update(id, { unseen: { ...unseen!, since: unseen!.since - 25 * HOUR, nextCheckAt: 0 } })
    expect(await a.sync()).toMatchObject({ deleted: 1 })
    expect((await a.revisions(id)).map((r) => r.content)).toEqual(['texto'])
  })
})

it('once the file was shown, a deletion in Drive is followed at once, as before', async () => {
  const { id } = await a.notes.create({ title: 'Nota', content: 'texto', accountId: 'alice' })
  await a.sync()
  expect((await a.note(id))?.unseen).toBeUndefined()
  drive.userDeleteForever(files()[0].id)
  expect(await a.sync()).toMatchObject({ deleted: 1 })
})

it('a DrivePad folder just created is not shown yet: no second one, and nothing is sent again', async () => {
  const bob = drive.addUser('bob')
  const c = await createDevice(drive, bob)
  drive.hideNew = true
  const { folderId } = await c.prepareFolder()
  expect(await c.prepareFolder()).toMatchObject({ folderId, outcome: 'reused', lostFolderId: null })
  const { id } = await c.notes.create({ title: 'Nota', content: 'texto', accountId: 'bob' })
  // Connecting again must not forget that the folder is new.
  await c.signIn(bob)
  for (let i = 0; i < 4; i++) await retry(c)
  expect(drive.count('createAppFolder', 'bob')).toBe(1)
  expect(await c.note(id)).toMatchObject({ deletedAt: null, conflict: null })
  show()
  await retry(c)
  expect(drive.appFolders('bob').map((f) => f.id)).toEqual([folderId])
  expect(drive.noteFiles('bob', { includeTrashed: true })).toHaveLength(1)
  expect((await c.accounts.get('bob'))?.folderUnseenSince).toBeUndefined()
  // From now on, not finding it is a loss.
  drive.userDeleteForever(folderId)
  expect(await c.prepareFolder()).toMatchObject({ outcome: 'created', lostFolderId: folderId })
  await c.close()
})

describe('a new folder that is not shown yet', () => {
  it('stays, and so does the note in it, in the same place', async () => {
    drive.hideNew = true
    const folderId = await a.folder('Estudos')
    const inner = await a.folder('Bíblia', folderId)
    const id = await unseenNote(inner)
    for (let i = 0; i < 4; i++) expect(await a.sync()).toMatchObject({ status: 'ok', deleted: 0, conflicts: 0 })
    expect(await a.tree()).toEqual(['Estudos / Bíblia / Nota', 'Estudos / Bíblia /', 'Estudos /'].sort())
    show()
    await a.notes.updateContent(id, 'texto 2')
    expect(await retry(a)).toMatchObject({ uploaded: 1, conflicts: 0 })
    expect(drive.tree('alice')).toEqual(['Estudos/Bíblia/Nota.md'])
    expect((await a.db.folders.get(inner))?.unseenSince).toBeUndefined()
    await b.sync()
    expect(await b.tree()).toEqual(await a.tree())
  })

  it('the note in it is shown first: nothing is moved, deleted or in conflict', async () => {
    drive.hideNew = true
    const folderId = await a.folder('Estudos')
    const id = await unseenNote(folderId)
    drive.unseen.delete(files()[0].id)
    await a.notes.updateContent(id, 'texto 2')
    for (let i = 0; i < 3; i++) expect(await retry(a)).toMatchObject({ deleted: 0, conflicts: 0 })
    expect(await a.note(id)).toMatchObject({ folderId, deletedAt: null, conflict: null, syncStatus: 'synced' })
    expect(drive.noteFile(id)?.content).toBe('texto 2')
  })

  it('renamed or deleted meanwhile: waits, and is sent once it is shown', async () => {
    drive.hideNew = true
    const renamed = await a.folder('Um')
    const deleted = await a.folder('Dois')
    await a.sync()
    await a.folders.rename(renamed, 'Um novo')
    await a.folders.remove(deleted)
    await retry(a)
    show()
    for (const d of [a, b]) await retry(d)
    expect(await b.tree()).toEqual(['Um novo /'])
    expect(await a.tree()).toEqual(['Um novo /'])
  })
})

describe('the DrivePad folder is never created twice on its own', () => {
  let c: Device
  let bob: DriveUser
  const created = () => drive.count('createAppFolder', 'bob')
  const account = async () => (await c.accounts.get('bob'))!
  /** As if that much time had passed since the folder was created. */
  const age = async (ms: number) => c.db.driveAccounts.update('bob', { folderUnseenSince: (await account()).folderUnseenSince! - ms })

  beforeEach(async () => {
    bob = drive.addUser('bob')
    c = await createDevice(drive, bob)
    drive.hideNew = true
  })
  afterEach(() => c.close())

  it.each([25 * HOUR, 30 * 24 * HOUR])('confirmed and not shown after %i ms: the ID and the notes stay, with a diagnosis, until it is shown', async (ms) => {
    const { folderId } = await c.prepareFolder()
    const { id } = await c.notes.create({ title: 'Nota', content: 'texto', accountId: 'bob' })
    await age(ms)
    const { folderUnseenSince } = await account()
    for (let i = 0; i < 3; i++) {
      const run = await retry(c)
      expect(run).toMatchObject({ status: 'error', deleted: 0, conflicts: 0, uploaded: 0 })
      expect(run.message).toMatch(/confirmou a criação da pasta DrivePad, mas ainda não a mostra/)
      // Connecting again gives the same answer, and can be tried again.
      await c.signIn(bob)
      await expect(c.prepareFolder()).rejects.toMatchObject({ kind: 'unconfirmed', retryable: true })
    }
    expect(created()).toBe(1)
    expect(await account()).toMatchObject({ folderId, folderUnseenSince, lostFolderId: null })
    await c.notes.updateContent(id, 'texto 2')
    expect(await c.note(id)).toMatchObject({ content: 'texto 2', deletedAt: null, conflict: null, syncStatus: 'pending' })
    expect(await c.queue()).toHaveLength(1)

    show()
    expect(await retry(c)).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(created()).toBe(1)
    expect(drive.noteFiles('bob', { includeTrashed: true }).map((f) => [f.content, f.parents])).toEqual([['texto 2', [folderId]]])
    expect((await account()).folderUnseenSince).toBeUndefined()
  })

  it('notes already sent to it are kept too', async () => {
    await c.prepareFolder()
    const { id } = await c.notes.create({ title: 'Nota', content: 'texto', accountId: 'bob' })
    expect(await c.sync()).toMatchObject({ uploaded: 1 })
    await age(48 * HOUR)
    for (let i = 0; i < 3; i++) expect(await retry(c)).toMatchObject({ status: 'error', deleted: 0 })
    expect(await c.note(id)).toMatchObject({ deletedAt: null, conflict: null })
    show()
    await retry(c)
    expect(created()).toBe(1)
    expect(drive.noteFiles('bob', { includeTrashed: true })).toHaveLength(1)
  })

  it('the connection drops right after the creation is confirmed: its ID was already saved', async () => {
    drive.onCall = (method) => {
      if (method === 'createAppFolder') drive.failNext('findAppFolders', new DriveApiError('network', 0, 'reset'))
    }
    await expect(c.prepareFolder()).rejects.toMatchObject({ kind: 'network' })
    const { folderId } = await account()
    expect(folderId).toBe([...drive.unseen][0])
    for (let i = 0; i < 3; i++) expect(await c.prepareFolder()).toMatchObject({ folderId, outcome: 'reused' })
    expect(created()).toBe(1)
  })

  it('shown by the search and not by its ID: it exists, and is used', async () => {
    const { folderId } = await c.prepareFolder()
    await age(48 * HOUR)
    show()
    const api = { ...drive.client(() => c.auth.getAccessToken()), getFile: async () => null }
    expect(await createAppFolderService({ drive: api, accounts: c.accounts, withLock: (_name, run) => run() }).ensure('bob')).toMatchObject({ folderId, outcome: 'reused' })
    expect((await account()).folderUnseenSince).toBeUndefined()
    expect(created()).toBe(1)
  })
})

it('the Assets folder is never created, or created again, by the sync of notes', async () => {
  const { folderId } = await a.prepareFolder()
  const assets = () => [...drive.files.values()].filter(isAssetsFolder)
  await a.sync()
  expect(assets()).toEqual([])
  const folder = drive.addAppFile('alice', {
    name: 'Assets',
    mimeType: FOLDER_MIME_TYPE,
    parents: [folderId],
    appProperties: { [ASSETS_FOLDER_MARKER.key]: ASSETS_FOLDER_MARKER.value },
  })
  drive.unseen.add(folder.id)
  for (let i = 0; i < 3; i++) expect(await retry(a)).toMatchObject({ status: 'ok' })
  expect(assets()).toEqual([folder])
  drive.userDeleteForever(folder.id)
  await retry(a)
  expect(assets()).toEqual([])
})
