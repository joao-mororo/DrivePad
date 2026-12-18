import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NOTE_ID_KEY } from '@/services/google/driveClient'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { Note } from '@/types/note'
import { md5 } from '@/utils/md5'
import { createConflictResolver } from './conflictResolution'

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
  await laptop.close()
  await phone.close()
})

/** A note exactly as a version before Markdown support left it: synced, and with no `format` field. */
async function legacyNote(fileName: string, content: string): Promise<{ note: Note; fileId: string }> {
  await laptop.sync() // creates the folder
  const [folder] = drive.appFolders('alice')
  const id = crypto.randomUUID()
  const file = drive.addAppFile('alice', { name: fileName, parents: [folder.id], content, appProperties: { [NOTE_ID_KEY]: id } })
  const title = fileName.replace(/\.txt$/, '')
  const note: Note = {
    id,
    title,
    content,
    createdAt: 111,
    updatedAt: 222,
    deletedAt: null,
    accountId: 'alice',
    driveFileId: file.id,
    syncStatus: 'synced',
    localVersion: 4,
    syncedVersion: 4,
    remoteMd5: md5(content),
    remoteName: fileName,
    remoteVersion: file.version!,
    remoteModifiedTime: file.modifiedTime!,
    syncedContentHash: md5(content),
    syncedTitle: title,
    conflict: null,
  }
  await laptop.db.notes.add(note)
  return { note, fileId: file.id }
}

describe('documents from before Markdown support', () => {
  it.each(['Diário.txt', 'Diário', 'versão 1.2'])('syncing %s changes nothing, here or in Drive', async (fileName) => {
    const { note, fileId } = await legacyNote(fileName, '* não é lista\n# nem título')
    const before = { ...drive.files.get(fileId)! }
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 0, downloaded: 0 })
    expect(await laptop.note(note.id)).toEqual(note)
    expect(drive.files.get(fileId)).toEqual(before)
  })

  it.each(['Diário.txt', 'Diário'])('editing %s uploads the text and keeps name, type and ID', async (fileName) => {
    const { note, fileId } = await legacyNote(fileName, 'antes')
    await laptop.notes.updateContent(note.id, 'depois')
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 1, conflicts: 0 })
    expect(drive.files.get(fileId)).toMatchObject({ name: fileName, mimeType: 'text/plain', content: 'depois' })
    expect(await laptop.note(note.id)).toMatchObject({ driveFileId: fileId, createdAt: 111, syncStatus: 'synced' })
    expect((await laptop.note(note.id))!.format).toBeUndefined()
    expect(drive.noteFiles('alice')).toHaveLength(1)

    await phone.sync()
    expect(await phone.note(note.id)).toMatchObject({ title: 'Diário', content: 'depois', format: 'text' })
  })

  it.each([
    ['Diário.txt', 'Agenda.txt'],
    ['Diário', 'Agenda'],
  ])('renaming %s gives %s', async (fileName, expected) => {
    const { note, fileId } = await legacyNote(fileName, 'x')
    await laptop.notes.rename(note.id, 'Agenda')
    await laptop.sync()
    expect(drive.files.get(fileId)).toMatchObject({ name: expected, content: 'x' })
  })

  it('a deleted document restored in Drive keeps having no extension', async () => {
    const { note, fileId } = await legacyNote('Diário', 'x')
    drive.userTrash(fileId)
    await laptop.notes.updateContent(note.id, 'y')
    await laptop.sync()
    await createConflictResolver(laptop.db, laptop.now).resolve(note.id, { type: 'keep-local' })
    await laptop.sync()
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Diário', content: 'y', trashed: false })
  })
})

describe('Markdown documents', () => {
  const source = '# Compras\n\n- [ ] pão\n- [x] leite\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'

  it('are created as .md, with the source text as it is, and reach another device', async () => {
    const note = await laptop.notes.create({ title: 'Compras', content: source, accountId: 'alice' })
    await laptop.sync()
    expect(drive.noteFile(note.id)).toMatchObject({ name: 'Compras.md', mimeType: 'text/markdown', content: source })
    await phone.sync()
    expect(await phone.note(note.id)).toMatchObject({ title: 'Compras', format: 'markdown', content: source })
  })

  it('keep the extension when renamed, also if the user types it', async () => {
    const note = await laptop.notes.create({ title: 'Compras', accountId: 'alice' })
    await laptop.sync()
    expect(await laptop.notes.rename(note.id, 'Feira.md')).toEqual({ ok: true, title: 'Feira' })
    await laptop.sync()
    expect(drive.noteFile(note.id)?.name).toBe('Feira.md')
    await phone.sync()
    expect(await phone.note(note.id)).toMatchObject({ title: 'Feira', format: 'markdown' })
  })

  it('edited offline on one device are uploaded later, once', async () => {
    const note = await laptop.notes.create({ title: 'Compras', content: source, accountId: 'alice' })
    await laptop.notes.updateContent(note.id, source.replace('[ ]', '[x]'))
    await laptop.sync()
    await laptop.sync()
    expect(drive.count('createNoteFile')).toBe(1)
    expect(drive.noteFiles('alice')).toHaveLength(1)
    expect(drive.noteFile(note.id)?.content).toContain('- [x] pão')
  })

  it('duplicating creates an independent file of the same kind and leaves the original alone', async () => {
    const { note, fileId } = await legacyNote('Diário.txt', 'texto')
    const copy = (await laptop.notes.duplicate(note.id))!
    const second = (await laptop.notes.duplicate(note.id))!
    expect(copy).toMatchObject({ title: 'Diário (cópia)', content: 'texto', format: 'text', accountId: 'alice', driveFileId: null })
    expect(second.title).toBe('Diário (cópia) 2')
    await laptop.sync()
    expect(drive.noteFile(copy.id)?.name).toBe('Diário (cópia).txt')
    expect(drive.noteFile(second.id)?.name).toBe('Diário (cópia) 2.txt')
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Diário.txt', content: 'texto' })
    expect(await laptop.note(note.id)).toEqual(note)
  })

  it.each([
    ['nota.md', 'nota (cópia).md'],
    ['nota.txt', 'nota (cópia).txt'],
    ['nota.markdown', 'nota (cópia).markdown'],
    ['Nota.MD', 'Nota (cópia).MD'],
    ['nota', 'nota (cópia)'],
    ['nota.md.txt', 'nota (cópia).txt'],
  ])('a copy of %s is %s, in the same folder, also on the other device', async (name, expected) => {
    const { note, fileId } = await legacyNote(name, 'texto')
    const before = { ...drive.files.get(fileId)! }
    const first = (await laptop.notes.duplicate(note.id))!
    expect(`${first.title}`).not.toMatch(/\.(md|txt|markdown)/i)
    const folder = await laptop.folder('Pasta')
    await laptop.notes.move(note.id, folder)
    const second = (await laptop.notes.duplicate(note.id))!
    expect([first.folderId, second.folderId]).toEqual([null, folder])
    await laptop.sync()
    expect(drive.noteFile(first.id)?.name).toBe(expected)
    expect(drive.noteFile(second.id)?.name).toBe(expected.replace('(cópia)', '(cópia) 2'))
    expect(drive.files.get(fileId)).toMatchObject({ name, id: before.id, content: before.content, md5Checksum: before.md5Checksum })
    await phone.sync()
    expect(await phone.note(first.id)).toMatchObject({ title: first.title, format: first.format, content: 'texto' })
    await phone.sync()
    await laptop.sync()
    expect(drive.noteFile(first.id)?.name).toBe(expected)
  })

  it('conflicts keep both texts, and every copy keeps the format', async () => {
    const note = await laptop.notes.create({ title: 'Plano', content: '# base', accountId: 'alice' })
    await laptop.sync()
    await phone.sync()
    await laptop.notes.updateContent(note.id, '# notebook')
    await phone.notes.updateContent(note.id, '# celular')
    await laptop.sync()
    expect(await phone.sync()).toMatchObject({ conflicts: 1 })
    const resolver = createConflictResolver(phone.db, phone.now)
    const copyId = (await resolver.resolve(note.id, { type: 'keep-both' }))!
    await phone.sync()
    expect(drive.noteFile(note.id)).toMatchObject({ name: 'Plano.md', content: '# celular' })
    expect(drive.noteFile(copyId)).toMatchObject({ name: 'Plano (Drive).md', content: '# notebook' })
    expect(drive.noteFiles('alice')).toHaveLength(2)

    const [revision] = await resolver.listRevisions(note.id)
    expect(await resolver.restoreRevision(revision.id!)).toMatchObject({ format: 'markdown' })
  })

  it('the format follows a file renamed in Drive', async () => {
    const { note, fileId } = await legacyNote('Diário.txt', '# oi')
    drive.userEdit(fileId, { name: 'Diário.md' })
    await laptop.sync()
    expect(await laptop.note(note.id)).toMatchObject({ title: 'Diário', format: 'markdown', content: '# oi' })
    expect(drive.files.get(fileId)?.name).toBe('Diário.md')
  })

  it('survive an older app version renaming x.md to x.md.txt', async () => {
    const note = await laptop.notes.create({ title: 'Plano', content: '# a', accountId: 'alice' })
    await laptop.sync()
    drive.userEdit(drive.noteFile(note.id)!.id, { name: 'Plano.md.txt', content: '# b' })
    await laptop.sync()
    expect(await laptop.note(note.id)).toMatchObject({ title: 'Plano', format: 'markdown', content: '# b' })
  })

  it('renamed to x.md.txt by an older version are recognized by a new device too, without touching the file', async () => {
    const note = await laptop.notes.create({ title: 'Plano', content: '# a', accountId: 'alice' })
    await laptop.sync()
    const fileId = drive.noteFile(note.id)!.id
    drive.userEdit(fileId, { name: 'Plano.md.txt' })
    const before = { ...drive.files.get(fileId)! }
    await phone.sync()
    expect(await phone.note(note.id)).toMatchObject({ title: 'Plano', format: 'markdown', content: '# a' })
    expect(drive.files.get(fileId)).toEqual(before)
  })

  it('an old note that really is called x.md stays plain text on a new device', async () => {
    const { note, fileId } = await legacyNote('leia.md.txt', 'x')
    await phone.sync()
    expect(await phone.note(note.id)).toMatchObject({ title: 'leia.md', format: 'text' })
    expect(drive.files.get(fileId)?.name).toBe('leia.md.txt')
  })

  it('a restored copy made before Markdown support comes back as plain text', async () => {
    const id = (await laptop.db.noteRevisions.add({
      noteId: 'x', accountId: null, title: 'Velha', content: 'a', source: 'local', reason: 'conflict-detected', createdAt: 1,
    })) as number
    expect(await createConflictResolver(laptop.db, laptop.now).restoreRevision(id)).toMatchObject({ format: 'text' })
  })
})

describe('recognizing .md notes recorded as plain text by an earlier version', () => {
  /** A device that received the note before being updated: same file, no format, the extension inside the title. */
  async function updatedDevice(fileName = 'Plano.md', content = '# a', changes: Partial<Note> = {}) {
    const { note, fileId } = await legacyNote(fileName, content)
    if (Object.keys(changes).length) await laptop.db.notes.update(note.id, changes)
    const before = (await laptop.note(note.id))!
    return { id: note.id, fileId, before, file: { ...drive.files.get(fileId)! } }
  }
  const writes = () => ['createNoteFile', 'updateNoteFile', 'releaseFolder', 'moveFile'].reduce((n, m) => n + drive.count(m as 'moveFile'), 0)
  const recognized = { format: 'markdown', title: 'Plano', syncedTitle: 'Plano' } as const

  it('1. downloaded for the first time by an updated device', async () => {
    const { id, fileId, file } = await updatedDevice()
    await phone.sync()
    expect(await phone.note(id)).toMatchObject({ title: 'Plano', format: 'markdown', content: '# a', driveFileId: fileId })
    expect(drive.files.get(fileId)).toEqual(file)
  })

  it.each([undefined, 'text'] as const)('2. already here with format %s: only format and title change, and only once', async (format) => {
    const { id, fileId, before, file } = await updatedDevice('Plano.md', '# a\r\n', format && { format })
    const sent = writes()
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 0, downloaded: 0, conflicts: 0 })
    const after = await laptop.note(id)
    expect(after).toEqual({ ...before, ...recognized })
    expect(await laptop.store.recognizeMarkdown('alice')).toBe(0)
    for (let i = 0; i < 3; i++) await laptop.sync()
    expect(await laptop.note(id)).toEqual(after)
    expect(await laptop.queue()).toEqual([])
    expect(await laptop.revisions(id)).toEqual([])
    expect(await laptop.db.notes.count()).toBe(1)
    expect(writes()).toBe(sent)
    expect(drive.files.get(fileId)).toEqual(file)
  })

  it('3. changed by another device meanwhile', async () => {
    const { id, fileId } = await updatedDevice()
    drive.userEdit(fileId, { content: '# b' })
    expect(await laptop.sync()).toMatchObject({ downloaded: 1, uploaded: 0, conflicts: 0 })
    expect(await laptop.note(id)).toMatchObject({ ...recognized, content: '# b', syncStatus: 'synced' })
  })

  it('3b. renamed to .md.txt by an older device before the recognition: same note, still Markdown', async () => {
    const { id, fileId } = await updatedDevice()
    drive.userEdit(fileId, { name: 'Plano.md.txt', content: '# b' })
    await laptop.sync()
    expect(await laptop.note(id)).toMatchObject({ ...recognized, content: '# b', remoteName: 'Plano.md.txt' })
    expect(drive.files.get(fileId)?.name).toBe('Plano.md.txt')
  })

  it('4. edited, then renamed, after the recognition', async () => {
    const { id, fileId } = await updatedDevice()
    await laptop.sync()
    await laptop.notes.updateContent(id, '# c')
    expect(await laptop.sync()).toMatchObject({ uploaded: 1, conflicts: 0 })
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Plano.md', mimeType: 'text/markdown', content: '# c' })
    await laptop.notes.rename(id, 'Agenda')
    await laptop.sync()
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Agenda.md', content: '# c' })
    expect(drive.noteFiles('alice')).toHaveLength(1)
  })

  it('4b. changes made before the recognition are sent, and a pending rename keeps the extension', async () => {
    const { id, fileId } = await updatedDevice()
    await laptop.notes.updateContent(id, '# pendente')
    await laptop.sync()
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Plano.md', content: '# pendente' })

    await laptop.db.notes.update(id, { title: 'Plano.md', syncedTitle: 'Plano.md', format: 'text' })
    await laptop.notes.rename(id, 'Agenda')
    await laptop.sync()
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Agenda.md', content: '# pendente' })
    expect(await laptop.note(id)).toMatchObject({ title: 'Agenda', format: 'markdown', syncStatus: 'synced' })
  })

  it.each(['Diário.txt', 'Diário', 'leia.md.txt', 'cmd', 'notas md'])(
    '5, 6 and 7. %s stays exactly as it is',
    async (fileName) => {
      const { id, fileId, before, file } = await updatedDevice(fileName, '# não é título')
      await laptop.sync()
      expect(await laptop.note(id)).toEqual(before)
      expect(drive.files.get(fileId)).toEqual(file)
    },
  )

  it('8. both sides changed: the conflict is raised and resolved as Markdown, losing no text', async () => {
    const { id, fileId } = await updatedDevice()
    await laptop.notes.updateContent(id, '# aqui')
    drive.userEdit(fileId, { content: '# lá' })
    expect(await laptop.sync()).toMatchObject({ conflicts: 1 })
    expect(await laptop.note(id)).toMatchObject({ ...recognized, content: '# aqui', conflict: { remoteTitle: 'Plano', remoteContent: '# lá' } })
    const copy = (await createConflictResolver(laptop.db, laptop.now).resolve(id, { type: 'keep-both' }))!
    await laptop.sync()
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Plano.md', content: '# aqui' })
    expect(drive.noteFile(copy)).toMatchObject({ name: 'Plano (Drive).md', content: '# lá' })
  })

  it.each(['keep-local', 'keep-remote'] as const)('8b. a conflict left open by the earlier version, resolved with %s', async (type) => {
    const { id, fileId } = await updatedDevice()
    await laptop.notes.updateContent(id, '# aqui')
    drive.userEdit(fileId, { content: '# lá' })
    const remote = drive.files.get(fileId)!
    const conflict = {
      kind: 'modified', remoteTitle: 'Plano.md', remoteContent: '# lá', remoteMd5: md5('# lá'), remoteName: 'Plano.md',
      remoteVersion: remote.version!, remoteModifiedTime: remote.modifiedTime!, detectedAt: 5,
    } as const
    await laptop.db.notes.update(id, { conflict, syncStatus: 'conflict' })
    const before = (await laptop.note(id))!
    const queue = await laptop.queue()
    await laptop.sync()
    expect(await laptop.note(id)).toEqual({ ...before, ...recognized, conflict: { ...conflict, remoteTitle: 'Plano' } })
    expect(await laptop.queue()).toEqual(queue)

    await createConflictResolver(laptop.db, laptop.now).resolve(id, { type })
    await laptop.sync()
    const content = type === 'keep-local' ? '# aqui' : '# lá'
    expect(await laptop.note(id)).toMatchObject({ title: 'Plano', format: 'markdown', content, conflict: null, syncStatus: 'synced' })
    expect(drive.files.get(fileId)).toMatchObject({ name: 'Plano.md', content })
  })

  it('leaves notes of other accounts alone', async () => {
    const { id } = await updatedDevice()
    await laptop.db.notes.update(id, { accountId: 'bob' })
    const before = await laptop.note(id)
    await laptop.sync()
    expect(await laptop.note(id)).toEqual(before)
  })
})
