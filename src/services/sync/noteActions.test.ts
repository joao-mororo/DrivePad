import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'

/** What the command palette does to a note, seen from Drive and from another device. */
let drive: FakeDrive
let laptop: Device
let phone: Device
beforeEach(async () => {
  drive = new FakeDrive()
  const alice = drive.addUser('alice')
  laptop = await createDevice(drive, alice)
  phone = await createDevice(drive, alice)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([laptop.close(), phone.close()])
})
const setup = async () => {
  const folder = await laptop.folder('Estudos')
  const note = await laptop.notes.create({ title: 'Sermão', content: '# Oi\n\n- [ ] item', accountId: 'alice', folderId: folder })
  await laptop.sync()
  await phone.sync()
  return { folder, note }
}

it('a copy made offline becomes a new file in the same folder, and the original is not touched', async () => {
  const { folder, note } = await setup()
  const original = await laptop.note(note.id)
  const copy = (await laptop.notes.duplicate(note.id))!
  const second = (await laptop.notes.duplicate(note.id))!
  expect(copy).toMatchObject({ title: 'Sermão (cópia)', content: note.content, folderId: folder, accountId: 'alice', driveFileId: null })
  expect(second.title).toBe('Sermão (cópia) 2')
  expect((await laptop.queue()).map((q) => [q.noteId, q.operation])).toEqual([[copy.id, 'upsert'], [second.id, 'upsert']])
  await laptop.sync()
  expect(drive.tree('alice').sort()).toEqual(['Estudos/Sermão (cópia) 2.md', 'Estudos/Sermão (cópia).md', 'Estudos/Sermão.md'])
  expect(await laptop.note(note.id)).toEqual(original)
  await phone.sync()
  expect(await phone.note(copy.id)).toMatchObject({ content: note.content })
  expect(await phone.tree()).toEqual(await laptop.tree())
})

it('the copy of a local-only note stays local, even in a folder that syncs', async () => {
  const { folder } = await setup()
  const local = await laptop.notes.create({ title: 'Só aqui', content: 'particular' })
  expect((await laptop.notes.move(local.id, folder)).ok).toBe(true)
  const copy = (await laptop.notes.duplicate(local.id))!
  expect(copy).toMatchObject({ folderId: folder, accountId: null })
  await laptop.sync()
  expect(drive.tree('alice')).toEqual(['Estudos/Sermão.md'])
})

it('renaming, moving and deleting offline reach Drive and the other device as the same file', async () => {
  const { note } = await setup()
  const fileId = (await laptop.note(note.id))!.driveFileId!
  const target = await laptop.folder('Arquivo')
  await laptop.notes.rename(note.id, 'Pregação')
  await laptop.notes.move(note.id, target)
  expect(await laptop.queue()).toHaveLength(2) // the folder and the note: one entry each, whatever the number of changes
  await laptop.sync()
  await phone.sync()
  expect(drive.tree('alice')).toEqual(['Arquivo/Pregação.md'])
  expect(await phone.note(note.id)).toMatchObject({ title: 'Pregação', driveFileId: fileId, content: note.content })

  await laptop.notes.remove(note.id)
  expect(await laptop.queue()).toMatchObject([{ noteId: note.id, operation: 'delete' }])
  await laptop.sync()
  await phone.sync()
  expect(drive.files.get(fileId)!.trashed).toBe(true)
  expect((await phone.notes.listActive()).map((n) => n.id)).not.toContain(note.id)

  await laptop.notes.restore(note.id)
  await laptop.sync()
  expect(drive.files.get(fileId)!.trashed).toBe(false)
})

it('a deletion never drops what another device wrote meanwhile', async () => {
  const { note } = await setup()
  await phone.notes.updateContent(note.id, 'escrito no celular')
  await phone.sync()
  await laptop.notes.remove(note.id)
  await laptop.sync()
  expect(drive.noteFile(note.id)).toMatchObject({ content: 'escrito no celular', trashed: false })
})
