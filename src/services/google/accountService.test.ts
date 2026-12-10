import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { createAccountsRepository, type AccountsRepository } from '@/services/storage/accountsRepository'
import { fakeAuth, FakeDrive } from '@/test/fakeDrive'
import type { DriveUser } from '@/types/google'
import { memoryLock } from '@/utils/lock'
import { createAccountService } from './accountService'
import { DriveApiError } from './driveErrors'
import { AuthCancelledError } from './googleAuth'

let database: DrivePadDatabase
let accounts: AccountsRepository
let drive: FakeDrive
let alice: DriveUser
let bob: DriveUser

function setup() {
  const auth = fakeAuth()
  const service = createAccountService({
    auth,
    drive: drive.client(() => auth.getAccessToken()),
    accounts,
    withLock: memoryLock,
  })
  return { auth, service }
}

beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
  accounts = createAccountsRepository(database)
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  bob = drive.addUser('bob')
})
afterEach(() => database.delete())

it('connecting creates the folder right after authorization and associates it with the account', async () => {
  const { auth, service } = setup()
  auth.nextUser = alice
  expect(await service.connect()).toEqual({ ok: true })

  const state = service.getState()
  expect(state.status).toBe('connected')
  if (state.status !== 'connected') return
  expect(state.account).toMatchObject({ accountId: 'alice', email: 'alice@example.com', connected: true })
  expect(state.folder.outcome).toBe('created')
  expect(await accounts.get('alice')).toMatchObject({ folderId: state.folder.folderId })
})

it('disconnecting keeps the folder, its files and the stored folder ID; reconnecting reuses them', async () => {
  const { auth, service } = setup()
  auth.nextUser = alice
  await service.connect()
  const folderId = (await accounts.get('alice'))!.folderId!
  const note = drive.addAppFile('alice', { name: 'nota.txt', parents: [folderId] })

  await service.disconnect()
  expect(service.getState()).toEqual({ status: 'disconnected' })
  expect(drive.files.get(folderId)?.trashed).toBe(false)
  expect(drive.files.get(note.id)?.trashed).toBe(false)
  expect(drive.count('trash')).toBe(0)
  expect(await accounts.get('alice')).toMatchObject({ folderId, connected: false })

  auth.nextUser = alice
  await service.connect()
  const state = service.getState()
  expect(state.status === 'connected' && state.folder).toMatchObject({ folderId, outcome: 'reused' })
  expect(drive.appFolders('alice')).toHaveLength(1)
})

it('switching to another account uses a separate folder; only one account is connected', async () => {
  const { auth, service } = setup()
  auth.nextUser = alice
  await service.connect()
  auth.nextUser = bob
  await service.connect()

  const aliceFolder = (await accounts.get('alice'))!.folderId
  const bobFolder = (await accounts.get('bob'))!.folderId
  expect(bobFolder).not.toBe(aliceFolder)
  expect(await accounts.getConnected()).toMatchObject({ accountId: 'bob' })
  expect((await accounts.get('alice'))?.connected).toBe(false)
})

it('on startup restores the remembered account as needs-auth, without any network call', async () => {
  await accounts.connect(alice)
  const { service } = setup()
  await service.init()
  expect(service.getState()).toMatchObject({ status: 'needs-auth', account: { accountId: 'alice' } })
  expect(drive.calls).toHaveLength(0)
})

it('reauthorizing passes the account e-mail as hint and recovers the existing folder', async () => {
  const first = setup()
  first.auth.nextUser = alice
  await first.service.connect()
  const folderId = (await accounts.get('alice'))!.folderId

  const { auth, service } = setup() // app restart: no token
  await service.init()
  auth.nextUser = alice
  await service.reauthorize()
  expect(auth.authorizeCalls.at(-1)).toEqual({ loginHint: 'alice@example.com' })
  const state = service.getState()
  expect(state.status === 'connected' && state.folder.folderId).toBe(folderId)
})

it('a cancelled popup restores the previous state', async () => {
  const { auth, service } = setup()
  auth.cancelNext = new AuthCancelledError('A janela de login foi fechada antes de concluir.')
  expect(await service.connect()).toEqual({ ok: false, message: 'A janela de login foi fechada antes de concluir.' })
  expect(service.getState()).toEqual({ status: 'disconnected' })
})

it('a transient folder error keeps the account and can be retried', async () => {
  const { auth, service } = setup()
  auth.nextUser = alice
  drive.failNext('findAppFolders', new DriveApiError('server', 503, 'backendError'))
  expect((await service.connect()).ok).toBe(false)
  expect(service.getState()).toMatchObject({ status: 'error', retryable: true, account: { accountId: 'alice' } })

  expect(await service.retry()).toEqual({ ok: true })
  expect(service.getState().status).toBe('connected')
  expect(drive.appFolders('alice')).toHaveLength(1)
})

it('a 401 during folder setup asks for re-authorization instead of failing', async () => {
  const { auth, service } = setup()
  auth.nextUser = alice
  drive.failNext('findAppFolders', new DriveApiError('auth', 401, 'Invalid Credentials'))
  expect((await service.connect()).ok).toBe(false)
  expect(service.getState()).toMatchObject({ status: 'needs-auth', account: { accountId: 'alice' } })
  expect((await accounts.get('alice'))?.folderId).toBeNull()
})

describe('without a configured client ID', () => {
  it('stays local-only', async () => {
    const service = createAccountService({ auth: null, drive: drive.client(async () => ''), accounts, withLock: memoryLock })
    await service.init()
    expect(service.getState()).toEqual({ status: 'unconfigured' })
    expect(await service.connect()).toMatchObject({ ok: false })
  })
})
