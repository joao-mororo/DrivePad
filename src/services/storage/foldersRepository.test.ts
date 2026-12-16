import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { createFoldersRepository } from './foldersRepository'
import { createNotesRepository } from './notesRepository'

let database: DrivePadDatabase
let folders: ReturnType<typeof createFoldersRepository>
let notes: ReturnType<typeof createNotesRepository>

beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
  let clock = 1000
  const now = () => ++clock
  folders = createFoldersRepository(database, now)
  notes = createNotesRepository(database, now)
})
afterEach(() => database.delete())

async function make(name: string, parentId: string | null = null, accountId: string | null = 'alice') {
  const result = await folders.create({ name, parentId, accountId })
  if (!result.ok) throw new Error(result.error)
  return result.value
}
const queued = async (id: string) => database.syncQueue.where('noteId').equals(id).first()

describe('create and rename', () => {
  it('saves the folder with its queue item, and it is there after reopening the database', async () => {
    const parent = await make('Estudos')
    const child = await make('  Bíblia ', parent.id)
    expect(child).toMatchObject({ name: 'Bíblia', parentId: parent.id, accountId: 'alice', driveFolderId: null, syncStatus: 'pending' })
    expect(await queued(child.id)).toMatchObject({ entity: 'folder', operation: 'upsert', status: 'pending' })
    database.close()
    const reopened = new DrivePadDatabase(database.name)
    expect(await reopened.folders.count()).toBe(2)
    reopened.close()
    await database.open()
  })
  it('refuses empty names and same-name siblings; the same name elsewhere is fine', async () => {
    const a = await make('A')
    expect((await folders.create({ name: ' ' })).ok).toBe(false)
    expect((await folders.create({ name: 'a' })).ok).toBe(false)
    expect((await folders.create({ name: 'A', parentId: a.id })).ok).toBe(true)
    expect((await folders.create({ name: 'B', parentId: 'nope' })).ok).toBe(false)
    expect(await database.folders.count()).toBe(2)
  })
  it('renaming changes neither the ID nor the notes inside', async () => {
    const a = await make('A')
    const note = await notes.create({ title: 'n', accountId: 'alice' })
    await notes.move(note.id, a.id)
    const before = await notes.get(note.id)
    expect(await folders.rename(a.id, 'B')).toEqual({ ok: true, value: 'B' })
    expect(await folders.get(a.id)).toMatchObject({ id: a.id, name: 'B' })
    expect(await notes.get(note.id)).toEqual(before)
    await make('C')
    expect((await folders.rename(a.id, 'c')).ok).toBe(false)
  })
  it('without an account nothing is queued', async () => {
    const local = await make('Local', null, null)
    expect(local).toMatchObject({ accountId: null, syncStatus: 'synced' })
    expect(await queued(local.id)).toBeUndefined()
  })
})

describe('notes', () => {
  it('every new note starts in the root', async () => {
    expect((await notes.create()).folderId).toBeNull()
  })
  it('root → folder → other folder → root keeps ID, text, dates and history', async () => {
    const [a, b] = [await make('A'), await make('B')]
    const note = await notes.create({ title: 'n', content: 'texto', accountId: 'alice' })
    await database.noteRevisions.add({ noteId: note.id, accountId: null, title: 'n', content: 'v0', source: 'local', reason: 'conflict-detected', createdAt: 1 })
    for (const target of [a.id, b.id, null]) {
      expect((await notes.move(note.id, target)).ok).toBe(true)
      expect(await notes.get(note.id)).toMatchObject({ id: note.id, folderId: target, content: 'texto', title: 'n', updatedAt: note.updatedAt, syncStatus: 'pending' })
    }
    expect((await notes.get(note.id))!.localVersion).toBe(note.localVersion + 3)
    expect(await database.noteRevisions.where('noteId').equals(note.id).count()).toBe(1)
  })
  it('refuses a missing or deleted folder and another account\'s folder', async () => {
    const bobs = await make('B', null, 'bob')
    const note = await notes.create({ accountId: 'alice' })
    expect((await notes.move(note.id, 'nope')).ok).toBe(false)
    expect((await notes.move(note.id, bobs.id)).ok).toBe(false)
    expect((await notes.get(note.id))!.folderId).toBeNull()
  })
  it('undoing a deletion after its folder was deleted brings the note back in the root', async () => {
    const a = await make('A')
    const note = await notes.create()
    await notes.move(note.id, a.id)
    await notes.remove(note.id)
    await folders.remove(a.id)
    expect((await notes.restore(note.id))!.folderId).toBeNull()
  })
  it('undoing a deletion returns the note to the folder it was in', async () => {
    const a = await make('A')
    const note = await notes.create()
    await notes.move(note.id, a.id)
    await notes.remove(note.id)
    expect((await notes.restore(note.id))!.folderId).toBe(a.id)
  })
})

describe('move folders', () => {
  it('moves the whole tree by changing only one parent', async () => {
    const [a, b] = [await make('A'), await make('B')]
    const child = await make('C', a.id)
    expect((await folders.move(a.id, b.id)).ok).toBe(true)
    expect((await folders.get(a.id))!.parentId).toBe(b.id)
    expect(await folders.get(child.id)).toEqual(child)
    expect((await folders.move(a.id, null)).ok).toBe(true)
  })
  it('refuses itself and its descendants', async () => {
    const a = await make('A')
    const b = await make('B', a.id)
    const c = await make('C', b.id)
    for (const target of [a.id, b.id, c.id]) expect((await folders.move(a.id, target)).ok).toBe(false)
    expect((await folders.get(a.id))!.parentId).toBeNull()
  })
})

describe('accounts', () => {
  it('a synced note moved into a local folder takes that folder, and the ones above, along', async () => {
    const top = await make('Topo', null, null)
    const inner = await make('Dentro', top.id)
    expect(inner.accountId).toBeNull() // a subfolder is where its parent is
    const note = await notes.create({ accountId: 'alice' })
    expect((await notes.move(note.id, inner.id)).ok).toBe(true)
    for (const id of [top.id, inner.id]) {
      expect(await folders.get(id)).toMatchObject({ accountId: 'alice', syncStatus: 'pending' })
      expect(await queued(id)).toMatchObject({ operation: 'upsert' })
    }
  })
  it('linking a note links its folders; other local notes there stay local', async () => {
    const a = await make('A', null, null)
    const [chosen, other] = [await notes.create(), await notes.create()]
    await notes.move(chosen.id, a.id)
    await notes.move(other.id, a.id)
    expect(await notes.linkToAccount([chosen.id], 'alice')).toBe(1)
    expect((await folders.get(a.id))!.accountId).toBe('alice')
    expect((await notes.get(other.id))!.accountId).toBeNull()
  })
  it('linking a folder links everything local inside it', async () => {
    const a = await make('A', null, null)
    const b = await make('B', a.id)
    const note = await notes.create()
    await notes.move(note.id, b.id)
    expect(await folders.linkToAccount(a.id, 'alice')).toEqual({ notes: 1 })
    expect((await folders.get(b.id))!.accountId).toBe('alice')
    expect((await notes.get(note.id))!.accountId).toBe('alice')
  })
})

describe('delete', () => {
  it('an empty folder', async () => {
    const a = await make('A')
    expect(await folders.remove(a.id)).toEqual({ notes: 0, folders: 1 })
    expect(await folders.listActive()).toEqual([])
    expect(await queued(a.id)).toMatchObject({ operation: 'delete' })
    expect(await folders.remove(a.id)).toBeNull()
    await make('A') // the name is free again
  })
  it('notes of the whole tree go to the root, intact; folders go away', async () => {
    const study = await make('Estudos')
    const bible = await make('Bíblia', study.id)
    const other = await make('Outra')
    const created = []
    for (const [title, folderId] of [['Teologia', study.id], ['Gênesis', bible.id], ['Romanos', bible.id], ['Fora', other.id]] as const) {
      const note = await notes.create({ title, content: `texto de ${title}`, accountId: 'alice' })
      await notes.move(note.id, folderId)
      created.push(note)
    }
    await database.notes.update(created[0].id, { driveFileId: 'driveFile0001' })
    expect(await folders.remove(study.id)).toEqual({ notes: 3, folders: 2 })
    expect((await folders.listActive()).map((f) => f.name)).toEqual(['Outra'])
    for (const note of created.slice(0, 3)) {
      expect(await notes.get(note.id)).toMatchObject({ folderId: null, title: note.title, content: note.content, updatedAt: note.updatedAt, deletedAt: null })
    }
    expect((await notes.get(created[0].id))!.driveFileId).toBe('driveFile0001')
    expect((await notes.get(created[3].id))!.folderId).toBe(other.id)
    expect(await database.notes.count()).toBe(4)
  })
  it('is all or nothing: a failure half-way leaves everything as it was', async () => {
    const a = await make('A')
    const note = await notes.create()
    await notes.move(note.id, a.id)
    const before = { notes: await database.notes.toArray(), folders: await database.folders.toArray(), queue: await database.syncQueue.toArray() }
    const fail = () => {
      throw new Error('disk full')
    }
    database.folders.hook('updating', fail)
    await expect(folders.remove(a.id)).rejects.toThrow('disk full')
    database.folders.hook('updating').unsubscribe(fail)
    expect({ notes: await database.notes.toArray(), folders: await database.folders.toArray(), queue: await database.syncQueue.toArray() }).toEqual(before)
  })
})
