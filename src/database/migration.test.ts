import Dexie from 'dexie'
import { expect, it } from 'vitest'
import { DrivePadDatabase } from './db'
import { SCHEMA_V2 } from './schema'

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
