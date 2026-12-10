import { afterEach, beforeEach, expect, it } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { createAccountsRepository } from './accountsRepository'
import { createNotesRepository } from './notesRepository'

let database: DrivePadDatabase
let notes: ReturnType<typeof createNotesRepository>

beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
  notes = createNotesRepository(database)
})
afterEach(() => database.delete())

it('notes are local-only unless created under an account', async () => {
  const local = await notes.create()
  const linked = await notes.create({ accountId: 'alice' })
  expect(local.accountId).toBeNull()
  expect(linked.accountId).toBe('alice')
})

it('links only the chosen, active, unlinked notes', async () => {
  const a = await notes.create({ title: 'A' })
  const b = await notes.create({ title: 'B' })
  const c = await notes.create({ title: 'C' })
  await notes.remove(c.id)

  expect(await notes.linkToAccount([a.id, c.id], 'alice')).toBe(1)
  expect((await notes.get(a.id))?.accountId).toBe('alice')
  expect((await notes.get(b.id))?.accountId).toBeNull() // not chosen
  expect((await notes.get(c.id))?.accountId).toBeNull() // deleted
  expect((await notes.listUnlinked()).map((n) => n.id)).toEqual([b.id])
})

it('never moves a note from one account to another', async () => {
  const note = await notes.create({ accountId: 'alice' })
  expect(await notes.linkToAccount([note.id], 'bob')).toBe(0)
  expect((await notes.get(note.id))?.accountId).toBe('alice')
})

it('linking makes sure the note has a pending upsert', async () => {
  const note = await notes.create()
  await database.syncQueue.clear()
  await notes.linkToAccount([note.id], 'alice')
  expect(await database.syncQueue.where('noteId').equals(note.id).first()).toMatchObject({ operation: 'upsert' })
})

it('the first-connection decision is stored per account and survives reconnects', async () => {
  const accounts = createAccountsRepository(database)
  const user = { permissionId: 'alice', emailAddress: 'a@x', displayName: 'A' }
  expect((await accounts.connect(user)).linkDecisionAt).toBeNull()
  await accounts.recordLinkDecision('alice')
  await accounts.disconnect('alice')
  expect((await accounts.connect(user)).linkDecisionAt).toBeTypeOf('number')
})
