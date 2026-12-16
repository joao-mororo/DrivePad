import Dexie from 'dexie'
import { expect, it } from 'vitest'
import { DrivePadDatabase } from './db'
import { folderIdOf } from '@/features/folders/folderRules'
import { SCHEMA_V2, SCHEMA_V3 } from './schema'

it('upgrades a v2 database: existing notes stay local-only and keep their data', async () => {
  const name = `test-${crypto.randomUUID()}`
  // A database as Phase 1 / folder setup left it.
  const old = new Dexie(name)
  old.version(2).stores(SCHEMA_V2)
  await old.open()
  await old.table('notes').add({
    id: 'n1',
    title: 'Antiga',
    content: 'texto de antes',
    createdAt: 1,
    updatedAt: 2,
    deletedAt: null,
    driveFileId: null,
    syncStatus: 'pending',
    localVersion: 3,
    syncedVersion: 0,
    remoteMd5: null,
    remoteModifiedTime: null,
    conflict: null,
  })
  await old.table('driveAccounts').add({ accountId: 'a', email: 'a@x', connected: true })
  old.close()

  const upgraded = new DrivePadDatabase(name)
  await upgraded.open()
  expect(await upgraded.notes.get('n1')).toMatchObject({
    content: 'texto de antes',
    localVersion: 3,
    accountId: null,
    remoteName: null,
    remoteVersion: null,
    syncedContentHash: null,
    syncedTitle: null,
  })
  expect(await upgraded.driveAccounts.get('a')).toMatchObject({ linkDecisionAt: null, connected: true })
  expect(await upgraded.noteRevisions.count()).toBe(0)
  await upgraded.delete()
})

const V3_NOTE = {
  id: 'n1',
  title: 'Antiga',
  content: 'texto de antes',
  format: 'markdown',
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
  accountId: 'alice',
  driveFileId: 'driveFile0001',
  syncStatus: 'synced',
  localVersion: 3,
  syncedVersion: 3,
  remoteMd5: 'abc',
  remoteName: 'Antiga.md',
  remoteVersion: '7',
  remoteModifiedTime: '2026-01-01T00:00:00.000Z',
  syncedContentHash: 'abc',
  syncedTitle: 'Antiga',
  conflict: null,
}
async function v3Database() {
  const old = new Dexie(`test-${crypto.randomUUID()}`)
  old.version(3).stores(SCHEMA_V3)
  await old.open()
  await old.table('notes').add(V3_NOTE)
  await old.table('syncQueue').add({ noteId: 'n1', operation: 'upsert', createdAt: 1, retryCount: 2, status: 'failed', nextAttemptAt: 5, lastError: 'x' })
  await old.table('noteRevisions').add({ noteId: 'n1', content: 'v0', createdAt: 1 })
  await old.table('driveAccounts').add({ accountId: 'alice', email: 'a@x', folderId: 'root0000001', connected: true, linkDecisionAt: 9 })
  return old
}

it('v3 → v4 (folders): notes, queue, history and account stay exactly as they were, in the root', async () => {
  const old = await v3Database()
  const tables = ['notes', 'syncQueue', 'noteRevisions', 'driveAccounts'] as const
  const before = await Promise.all(tables.map((t) => old.table(t).toArray()))
  old.close()
  const upgraded = new DrivePadDatabase(old.name)
  await upgraded.open()
  expect(await Promise.all(tables.map((t) => upgraded.table(t).toArray()))).toEqual(before)
  expect(folderIdOf((await upgraded.notes.get('n1'))!)).toBeNull()
  expect(await upgraded.folders.count()).toBe(0)
  await upgraded.delete()
})

it('a window still running the previous version does not block the upgrade and can go on saving', async () => {
  const old = await v3Database() // stays open
  const upgraded = new DrivePadDatabase(old.name)
  await upgraded.open()
  await old.table('notes').update('n1', { content: 'digitado na janela antiga' })
  expect(await upgraded.notes.get('n1')).toEqual({ ...V3_NOTE, content: 'digitado na janela antiga' })
  old.close()
  await upgraded.delete()
})
