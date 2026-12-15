import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { createNotesRepository } from './notesRepository'
import { createSyncQueueRepository } from './syncQueueRepository'

let database: DrivePadDatabase
let clock: number
let repo: ReturnType<typeof createNotesRepository>
let queue: ReturnType<typeof createSyncQueueRepository>

beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
  clock = 1_000
  repo = createNotesRepository(database, () => clock)
  queue = createSyncQueueRepository(database)
})

afterEach(async () => {
  await database.delete()
})

describe('create', () => {
  it('persists a note with a UUID, version 1 and a pending upsert', async () => {
    const note = await repo.create({ content: 'olá' })
    expect(note.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(await repo.get(note.id)).toMatchObject({
      title: 'Sem título',
      content: 'olá',
      localVersion: 1,
      syncedVersion: 0,
      syncStatus: 'pending',
      deletedAt: null,
      driveFileId: null,
    })
    expect(await queue.list()).toMatchObject([{ noteId: note.id, operation: 'upsert', status: 'pending' }])
  })

  it('gives new notes unique default titles', async () => {
    const a = await repo.create()
    const b = await repo.create()
    const c = await repo.create()
    expect([a.title, b.title, c.title]).toEqual(['Sem título', 'Sem título 2', 'Sem título 3'])
  })
})

describe('updateContent', () => {
  it('bumps localVersion and keeps a single coalesced queue item', async () => {
    const note = await repo.create()
    clock = 2_000
    expect(await repo.updateContent(note.id, 'a')).toBe(2)
    expect(await repo.updateContent(note.id, 'ab')).toBe(3)
    expect(await repo.get(note.id)).toMatchObject({ content: 'ab', localVersion: 3, updatedAt: 2_000 })
    expect(await queue.count()).toBe(1)
  })

  it('is a no-op when content is unchanged', async () => {
    const note = await repo.create({ content: 'x' })
    expect(await repo.updateContent(note.id, 'x')).toBe(1)
    expect((await repo.get(note.id))?.updatedAt).toBe(1_000)
  })

  it('refuses to write to a deleted note', async () => {
    const note = await repo.create({ content: 'x' })
    await repo.remove(note.id)
    expect(await repo.updateContent(note.id, 'y')).toBeNull()
    expect((await repo.get(note.id))?.content).toBe('x')
  })

  it('keeps a conflict flagged while the user keeps typing', async () => {
    const note = await repo.create()
    await database.notes.update(note.id, { syncStatus: 'conflict' })
    await repo.updateContent(note.id, 'more')
    expect((await repo.get(note.id))?.syncStatus).toBe('conflict')
  })

  it('rolls back the note when the queue write fails (atomicity)', async () => {
    const note = await repo.create({ content: 'before' })
    clock = 2_000 // makes the queue update a real change, so the hook fires
    // Sabotage the queue: a hook that throws inside the transaction.
    const hook = () => {
      throw new Error('queue unavailable')
    }
    database.syncQueue.hook('updating', hook)
    await expect(repo.updateContent(note.id, 'after')).rejects.toThrow('queue unavailable')
    database.syncQueue.hook('updating').unsubscribe(hook)
    expect(await repo.get(note.id)).toMatchObject({ content: 'before', localVersion: 1 })
  })
})

describe('rename', () => {
  it('sanitizes, versions and enqueues', async () => {
    const note = await repo.create({ format: 'text' })
    const result = await repo.rename(note.id, '  Lista: compras?.txt ')
    expect(result).toEqual({ ok: true, title: 'Lista compras' })
    expect(await repo.get(note.id)).toMatchObject({ title: 'Lista compras', localVersion: 2 })
  })

  it('rejects empty and duplicate names without writing', async () => {
    const a = await repo.create({ title: 'Ideias' })
    const b = await repo.create()
    expect(await repo.rename(b.id, '   ')).toMatchObject({ ok: false })
    expect(await repo.rename(b.id, 'IDEIAS')).toMatchObject({ ok: false })
    expect((await repo.get(b.id))?.localVersion).toBe(1)
    // Changing only the case of its own title is allowed.
    expect(await repo.rename(a.id, 'IDEIAS')).toEqual({ ok: true, title: 'IDEIAS' })
  })
})

describe('remove / restore', () => {
  it('creates a tombstone and replaces the pending upsert with a delete', async () => {
    const note = await repo.create({ content: 'keep me' })
    clock = 5_000
    expect(await repo.remove(note.id)).toBe(true)
    expect(await repo.get(note.id)).toMatchObject({ deletedAt: 5_000, content: 'keep me', localVersion: 2 })
    expect(await queue.list()).toMatchObject([{ noteId: note.id, operation: 'delete' }])
    expect(await repo.listActive()).toEqual([])
  })

  it('restore undoes the deletion and turns the operation back into an upsert', async () => {
    const note = await repo.create({ content: 'keep me' })
    await repo.remove(note.id)
    const restored = await repo.restore(note.id)
    expect(restored).toMatchObject({ deletedAt: null, localVersion: 3, content: 'keep me' })
    expect(await queue.list()).toMatchObject([{ operation: 'upsert' }])
  })

  it('restore picks a free title if the old one was reused', async () => {
    const note = await repo.create({ title: 'Diário' })
    await repo.remove(note.id)
    await repo.create({ title: 'Diário' })
    expect((await repo.restore(note.id))?.title).toBe('Diário 2')
  })

  it('a deleted note does not free its queue slot: still one item per note', async () => {
    const note = await repo.create()
    await repo.remove(note.id)
    await repo.restore(note.id)
    await repo.remove(note.id)
    expect(await queue.count()).toBe(1)
  })
})

describe('listActive', () => {
  it('returns non-deleted notes, most recently updated first', async () => {
    const a = await repo.create({ title: 'A' })
    clock = 2_000
    const b = await repo.create({ title: 'B' })
    clock = 3_000
    await repo.updateContent(a.id, 'edited')
    const c = await repo.create({ title: 'C' })
    await repo.remove(c.id)
    expect((await repo.listActive()).map((n) => n.id)).toEqual([a.id, b.id])
  })
})

describe('updateContent with a base text', () => {
  it('keeps a version written elsewhere as a recovery copy before replacing it', async () => {
    const note = await repo.create({ content: 'base' })
    clock++
    await repo.updateContent(note.id, 'veio do Drive') // e.g. sync, while the editor had unsaved typing
    clock++
    await repo.updateContent(note.id, 'base + digitação', 'base')

    expect((await repo.get(note.id))?.content).toBe('base + digitação')
    const copies = await database.noteRevisions.where('noteId').equals(note.id).toArray()
    expect(copies).toMatchObject([{ content: 'veio do Drive', reason: 'replaced-while-editing' }])
  })

  it('makes no copy when the stored text is still the base', async () => {
    const note = await repo.create({ content: 'base' })
    clock++
    await repo.updateContent(note.id, 'base!', 'base')
    expect(await database.noteRevisions.count()).toBe(0)
  })
})
