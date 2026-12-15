import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'

let drive: FakeDrive
let alice: DriveUser
let laptop: Device
let phone: Device

/** A note created on the laptop and already present on both devices. */
async function sharedNote(content = 'base') {
  const note = await laptop.notes.create({ title: 'Plano', content, accountId: 'alice', format: 'text' })
  await laptop.sync()
  await phone.sync()
  return note
}

beforeEach(async () => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  laptop = await createDevice(drive, alice)
  phone = await createDevice(drive, alice)
})
afterEach(async () => {
  await laptop.close()
  await phone.close()
})

describe('simultaneous edits', () => {
  it('detects the conflict, overwrites nothing and keeps both versions', async () => {
    const note = await sharedNote()
    await laptop.notes.updateContent(note.id, 'versão do notebook')
    await phone.notes.updateContent(note.id, 'versão do celular')

    await laptop.sync() // wins the race to Drive
    const result = await phone.sync()

    expect(result).toMatchObject({ conflicts: 1, uploaded: 0 })
    expect(drive.noteFile(note.id)?.content).toBe('versão do notebook') // not overwritten
    const local = await phone.note(note.id)
    expect(local).toMatchObject({
      content: 'versão do celular', // local text intact
      syncStatus: 'conflict',
      conflict: { kind: 'modified', remoteContent: 'versão do notebook', remoteTitle: 'Plano' },
    })
    // Recovery copies of both sides.
    const revisions = await phone.revisions(note.id)
    expect(revisions.map((r) => [r.source, r.content]).sort()).toEqual([
      ['local', 'versão do celular'],
      ['remote', 'versão do notebook'],
    ])
    // The queued upload waits for the user's decision.
    expect(await phone.queue()).toHaveLength(1)
    await phone.sync()
    expect(drive.noteFile(note.id)?.content).toBe('versão do notebook')
  })

  it('does not detect a conflict when both devices typed the same text', async () => {
    const note = await sharedNote()
    await laptop.notes.updateContent(note.id, 'igual')
    await phone.notes.updateContent(note.id, 'igual')
    await laptop.sync()
    expect(await phone.sync()).toMatchObject({ conflicts: 0 })
    expect(await phone.note(note.id)).toMatchObject({ syncStatus: 'synced', content: 'igual' })
  })

  it('merges a local rename with a remote content edit without a conflict', async () => {
    const note = await sharedNote()
    await laptop.notes.updateContent(note.id, 'texto novo')
    await laptop.sync()
    await phone.notes.rename(note.id, 'Plano B')

    expect(await phone.sync()).toMatchObject({ conflicts: 0 })
    expect(await phone.note(note.id)).toMatchObject({ title: 'Plano B', content: 'texto novo', syncStatus: 'synced' })
    expect(drive.noteFile(note.id)).toMatchObject({ name: 'Plano B.txt', content: 'texto novo' })
  })

  it('merges a local content edit with a remote rename', async () => {
    const note = await sharedNote()
    await laptop.notes.rename(note.id, 'Renomeado')
    await laptop.sync()
    await phone.notes.updateContent(note.id, 'editado no celular')

    expect(await phone.sync()).toMatchObject({ conflicts: 0 })
    expect(drive.noteFile(note.id)).toMatchObject({ name: 'Renomeado.txt', content: 'editado no celular' })
    expect(await phone.note(note.id)).toMatchObject({ title: 'Renomeado', syncStatus: 'synced' })
  })

  it('detects a conflict that appears between pull and push (check right before upload)', async () => {
    const note = await sharedNote()
    await phone.notes.updateContent(note.id, 'celular')
    // The laptop writes to Drive while the phone is between its pull and push.
    drive.onCall = async (method) => {
      if (method !== 'getFile' || drive.count('getFile', 'alice') < 2) return
      drive.onCall = null
      drive.userEdit(drive.noteFile(note.id)!.id, { content: 'escrito no meio' })
    }
    const result = await phone.sync()
    expect(result.conflicts).toBe(1)
    expect(drive.noteFile(note.id)?.content).toBe('escrito no meio')
    expect((await phone.note(note.id))?.conflict?.remoteContent).toBe('escrito no meio')
  })

  it('keeps editing allowed during a conflict without losing the conflict', async () => {
    const note = await sharedNote()
    await laptop.notes.updateContent(note.id, 'L')
    await phone.notes.updateContent(note.id, 'P')
    await laptop.sync()
    await phone.sync()
    await phone.notes.updateContent(note.id, 'P2')
    expect(await phone.note(note.id)).toMatchObject({ content: 'P2', syncStatus: 'conflict' })
  })
})

describe('deletions (tombstones)', () => {
  it('a note deleted offline is trashed in Drive and does not come back on the other device', async () => {
    const note = await sharedNote()
    await laptop.notes.remove(note.id) // offline: no sync yet
    expect((await laptop.note(note.id))?.deletedAt).not.toBeNull()

    await laptop.sync()
    expect(drive.noteFiles('alice')).toHaveLength(0)
    expect(drive.noteFiles('alice', { includeTrashed: true })[0].trashed).toBe(true)

    expect(await phone.sync()).toMatchObject({ deleted: 1 })
    const onPhone = await phone.note(note.id)
    expect(onPhone).toMatchObject({ syncStatus: 'synced', accountId: 'alice', driveFileId: drive.noteFiles('alice', { includeTrashed: true })[0].id })
    expect(onPhone?.deletedAt).not.toBeNull()
    expect(await phone.notes.listActive()).toEqual([])

    // Later runs keep it deleted on both devices.
    await phone.sync()
    await laptop.sync()
    expect(await laptop.notes.listActive()).toEqual([])
    expect(await phone.notes.listActive()).toEqual([])
  })

  it('a device that never had the note ignores its trashed file', async () => {
    const note = await sharedNote()
    await laptop.notes.remove(note.id)
    await laptop.sync()
    const tablet = await createDevice(drive, alice)
    await tablet.sync()
    expect(await tablet.note(note.id)).toBeUndefined()
    await tablet.close()
  })

  it('deleted on both devices offline: finalizes without a conflict', async () => {
    const note = await sharedNote()
    await laptop.notes.remove(note.id)
    await phone.notes.remove(note.id)
    await laptop.sync()
    expect(await phone.sync()).toMatchObject({ conflicts: 0 })
    expect(await phone.queue()).toEqual([])
  })

  it('deleted here while edited on the other device → conflict, nothing lost', async () => {
    const note = await sharedNote()
    await laptop.notes.updateContent(note.id, 'editado no notebook')
    await laptop.sync()
    await phone.notes.remove(note.id)

    expect(await phone.sync()).toMatchObject({ conflicts: 1 })
    expect(drive.noteFile(note.id)?.content).toBe('editado no notebook') // not trashed
    expect(await phone.note(note.id)).toMatchObject({
      syncStatus: 'conflict',
      conflict: { kind: 'modified-after-delete', remoteContent: 'editado no notebook' },
    })
  })

  it('edited here while trashed on the other device → conflict, local text kept', async () => {
    const note = await sharedNote()
    await laptop.notes.remove(note.id)
    await laptop.sync()
    await phone.notes.updateContent(note.id, 'trabalho do celular')

    expect(await phone.sync()).toMatchObject({ conflicts: 1 })
    expect(await phone.note(note.id)).toMatchObject({
      deletedAt: null,
      content: 'trabalho do celular',
      syncStatus: 'conflict',
      conflict: { kind: 'deleted-remotely' },
    })
  })

  it('a note deleted before it was ever uploaded makes no remote call', async () => {
    const note = await laptop.notes.create({ content: 'rascunho', accountId: 'alice' })
    await laptop.notes.remove(note.id)
    await laptop.sync()
    expect(drive.noteFiles('alice', { includeTrashed: true })).toHaveLength(0)
    expect(await laptop.queue()).toEqual([])
    expect((await laptop.note(note.id))?.accountId).toBe('alice') // identifiers preserved
  })

  it('undo after a synced deletion restores the same file (untrash), not a copy', async () => {
    const note = await sharedNote('importante')
    await laptop.notes.remove(note.id)
    await laptop.sync()
    await laptop.notes.restore(note.id)
    expect(await laptop.sync()).toMatchObject({ conflicts: 0, uploaded: 1 })
    expect(drive.noteFiles('alice', { includeTrashed: true })).toHaveLength(1)
    expect(drive.noteFile(note.id)?.content).toBe('importante')

    // The other device, which had applied the deletion, gets it back.
    await phone.sync()
    expect(await phone.note(note.id)).toMatchObject({ deletedAt: null, content: 'importante' })
  })
})
