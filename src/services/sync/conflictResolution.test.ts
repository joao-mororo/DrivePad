import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'
import { ConflictResolutionError, createConflictResolver, type ConflictResolver } from './conflictResolution'

let drive: FakeDrive
let alice: DriveUser
let laptop: Device
let phone: Device
let resolver: ConflictResolver

async function sharedNote(content = 'base') {
  const note = await laptop.notes.create({ title: 'Plano', content, accountId: 'alice', format: 'text' })
  await laptop.sync()
  await phone.sync()
  return note
}

/** Laptop and phone edit the same note; the phone ends up with a `modified` conflict. */
async function modifiedConflict() {
  const note = await sharedNote()
  await laptop.notes.updateContent(note.id, 'notebook')
  await phone.notes.updateContent(note.id, 'celular')
  await laptop.sync()
  await phone.sync()
  expect((await phone.note(note.id))?.conflict?.kind).toBe('modified')
  return note
}

const resolvedRevisions = async (noteId: string) =>
  (await phone.revisions(noteId)).filter((r) => r.reason === 'conflict-resolved').map((r) => [r.source, r.content])

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  laptop = await createDevice(drive, alice)
  phone = await createDevice(drive, alice)
  resolver = createConflictResolver(phone.db, phone.now)
})
afterEach(async () => {
  await laptop.close()
  await phone.close()
})

describe('modified on both devices', () => {
  it('keep this device: uploads the local text, the Drive text stays recoverable', async () => {
    const note = await modifiedConflict()
    await resolver.resolve(note.id, { type: 'keep-local' })
    expect(await phone.note(note.id)).toMatchObject({ conflict: null, syncStatus: 'pending', content: 'celular' })

    expect(await phone.sync()).toMatchObject({ conflicts: 0, uploaded: 1 })
    expect(drive.noteFile(note.id)?.content).toBe('celular')
    expect(await resolvedRevisions(note.id)).toEqual([['remote', 'notebook']])

    await laptop.sync()
    expect(await laptop.note(note.id)).toMatchObject({ content: 'celular', syncStatus: 'synced' })
  })

  it('keep Drive: takes the remote text without uploading anything', async () => {
    const note = await modifiedConflict()
    await resolver.resolve(note.id, { type: 'keep-remote' })
    expect(await phone.note(note.id)).toMatchObject({ conflict: null, syncStatus: 'synced', content: 'notebook' })
    expect(await phone.queue()).toEqual([])
    expect(await resolvedRevisions(note.id)).toEqual([['local', 'celular']])

    const version = drive.noteFile(note.id)?.version
    expect(await phone.sync()).toMatchObject({ conflicts: 0, uploaded: 0, downloaded: 0 })
    expect(drive.noteFile(note.id)?.version).toBe(version)
  })

  it('keep both: local wins in place and the Drive text becomes a new synced note', async () => {
    const note = await modifiedConflict()
    const copyId = await resolver.resolve(note.id, { type: 'keep-both' })
    expect(copyId).not.toBeNull()
    expect(await phone.note(copyId!)).toMatchObject({ title: 'Plano (Drive)', content: 'notebook', accountId: 'alice' })

    await phone.sync()
    expect(drive.noteFile(note.id)?.content).toBe('celular')
    expect(drive.noteFile(copyId!)).toMatchObject({ name: 'Plano (Drive).txt', content: 'notebook' })

    await laptop.sync()
    expect((await laptop.notes.listActive()).map((n) => n.content).sort()).toEqual(['celular', 'notebook'])
  })

  it('combine: the edited text wins and both originals are kept', async () => {
    const note = await modifiedConflict()
    await resolver.resolve(note.id, { type: 'merge', content: 'celular + notebook' })
    await phone.sync()
    expect(drive.noteFile(note.id)?.content).toBe('celular + notebook')
    expect((await resolvedRevisions(note.id)).sort()).toEqual([
      ['local', 'celular'],
      ['remote', 'notebook'],
    ])
  })

  it('a newer remote edit after the decision raises a new conflict instead of overwriting', async () => {
    const note = await modifiedConflict()
    await resolver.resolve(note.id, { type: 'keep-local' })
    await laptop.notes.updateContent(note.id, 'notebook de novo')
    await laptop.sync()
    expect(await phone.sync()).toMatchObject({ conflicts: 1 })
    expect(drive.noteFile(note.id)?.content).toBe('notebook de novo')
  })

  it('rejects resolving a note without a conflict', async () => {
    const note = await sharedNote()
    await expect(resolver.resolve(note.id, { type: 'keep-local' })).rejects.toBeInstanceOf(ConflictResolutionError)
  })
})

describe('deleted on one side, edited on the other', () => {
  async function deletedRemotely() {
    const note = await sharedNote('original')
    await laptop.notes.remove(note.id)
    await laptop.sync()
    await phone.notes.updateContent(note.id, 'trabalho do celular')
    await phone.sync()
    expect((await phone.note(note.id))?.conflict?.kind).toBe('deleted-remotely')
    return note
  }

  it('restore: untrashes the same Drive file with the local text, and the other device gets it back', async () => {
    const note = await deletedRemotely()
    await resolver.resolve(note.id, { type: 'keep-local' })
    expect(await phone.sync()).toMatchObject({ conflicts: 0, uploaded: 1 })
    expect(drive.noteFiles('alice', { includeTrashed: true })).toHaveLength(1) // same file, no copy
    expect(drive.noteFile(note.id)).toMatchObject({ trashed: false, content: 'trabalho do celular' })

    await laptop.sync()
    expect(await laptop.note(note.id)).toMatchObject({ deletedAt: null, content: 'trabalho do celular' })
  })

  it('restore with the same text still revives it on the other device', async () => {
    const note = await sharedNote('original')
    await laptop.notes.remove(note.id)
    await laptop.sync()
    // Edited and reverted: unsynced, but with the original text.
    await phone.notes.updateContent(note.id, 'x')
    await phone.notes.updateContent(note.id, 'original')
    await phone.sync()
    await resolver.resolve(note.id, { type: 'keep-local' })
    await phone.sync()
    await laptop.sync()
    expect(await laptop.note(note.id)).toMatchObject({ deletedAt: null, content: 'original' })
  })

  it('restore after the file was deleted forever creates it again under the same note ID', async () => {
    const note = await sharedNote('original')
    await phone.notes.updateContent(note.id, 'trabalho do celular')
    drive.userDeleteForever(drive.noteFile(note.id)!.id)
    await phone.sync()
    expect((await phone.note(note.id))?.conflict?.kind).toBe('deleted-remotely')

    await resolver.resolve(note.id, { type: 'keep-local' })
    await phone.sync()
    expect(drive.noteFile(note.id)?.content).toBe('trabalho do celular')
  })

  it('confirm the deletion: the local text goes to the saved versions and the note stays deleted', async () => {
    const note = await deletedRemotely()
    await resolver.resolve(note.id, { type: 'keep-remote' })
    expect((await phone.note(note.id))?.deletedAt).not.toBeNull()
    expect(await resolvedRevisions(note.id)).toEqual([['local', 'trabalho do celular']])

    expect(await phone.sync()).toMatchObject({ conflicts: 0, uploaded: 0 })
    expect(drive.noteFiles('alice')).toHaveLength(0)
    expect(await phone.notes.listActive()).toEqual([])
  })

  async function modifiedAfterDelete() {
    const note = await sharedNote('original')
    await laptop.notes.updateContent(note.id, 'editado no notebook')
    await laptop.sync()
    await phone.notes.remove(note.id)
    await phone.sync()
    expect((await phone.note(note.id))?.conflict?.kind).toBe('modified-after-delete')
    return note
  }

  it('confirm the local deletion: trashes the file; the remote edit stays recoverable', async () => {
    const note = await modifiedAfterDelete()
    await resolver.resolve(note.id, { type: 'keep-local' })
    expect(await phone.sync()).toMatchObject({ conflicts: 0, deleted: 1 })
    expect(drive.noteFiles('alice')).toHaveLength(0)
    expect(await resolvedRevisions(note.id)).toEqual([['remote', 'editado no notebook']])

    await laptop.sync()
    expect(await laptop.notes.listActive()).toEqual([])
  })

  it('restore the Drive version: the note comes back here with the remote text', async () => {
    const note = await modifiedAfterDelete()
    await resolver.resolve(note.id, { type: 'keep-remote' })
    expect(await phone.note(note.id)).toMatchObject({ deletedAt: null, content: 'editado no notebook', syncStatus: 'synced' })
    expect(await phone.sync()).toMatchObject({ conflicts: 0, uploaded: 0, deleted: 0 })
    expect(drive.noteFile(note.id)?.trashed).toBe(false)
  })

  it('offers no merge or keep-both for deletions', async () => {
    const note = await modifiedAfterDelete()
    await expect(resolver.resolve(note.id, { type: 'keep-both' })).rejects.toBeInstanceOf(ConflictResolutionError)
    expect((await phone.note(note.id))?.syncStatus).toBe('conflict')
  })
})

describe('saved versions', () => {
  it('lists recovery copies newest first and restores one as a new note', async () => {
    const note = await modifiedConflict()
    const revisions = await resolver.listRevisions(note.id)
    expect(revisions.length).toBeGreaterThanOrEqual(2)
    expect(revisions[0].createdAt).toBeGreaterThanOrEqual(revisions.at(-1)!.createdAt)

    const remote = revisions.find((r) => r.source === 'remote')!
    const restored = await resolver.restoreRevision(remote.id!)
    expect(restored).toMatchObject({ title: 'Plano (recuperada)', content: 'notebook', accountId: 'alice' })
    expect((await phone.note(note.id))?.syncStatus).toBe('conflict') // original untouched

    await phone.sync()
    expect(drive.noteFile(restored.id)?.content).toBe('notebook')
  })
})
