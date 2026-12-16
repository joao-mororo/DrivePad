import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { createAccountsRepository, type AccountsRepository } from '@/services/storage/accountsRepository'
import { fakeAuth, FakeDrive } from '@/test/fakeDrive'
import type { DriveUser } from '@/types/google'
import { memoryLock } from '@/utils/lock'
import { createAccountService, type AccountChannel, type AccountChannelMessage } from './accountService'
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
    drive: drive.client(() => auth.getAccessToken()), identify: drive.identify,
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
  expect(drive.count('releaseFolder')).toBe(0)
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
    const service = createAccountService({ auth: null, drive: drive.client(async () => ''), identify: drive.identify, accounts, withLock: memoryLock })
    await service.init()
    expect(service.getState()).toEqual({ status: 'unconfigured' })
    expect(await service.connect()).toMatchObject({ ok: false })
  })
})

describe('authorization loss and recovery', () => {
  /** A BroadcastChannel between simulated tabs: a message reaches every tab but the sender. */
  function channelBus() {
    const tabs: ((m: AccountChannelMessage) => void)[] = []
    return () => {
      const own: ((m: AccountChannelMessage) => void)[] = []
      const channel: AccountChannel = {
        post: (m) => tabs.filter((l) => !own.includes(l)).forEach((l) => l(m)),
        subscribe(listener) {
          own.push(listener)
          tabs.push(listener)
        },
      }
      return channel
    }
  }

  function tab(channel?: AccountChannel) {
    const auth = fakeAuth()
    const diagnostics = { recordNeedsAuth: vi.fn() }
    const forget = vi.spyOn(auth, 'forget')
    const service = createAccountService({
      auth,
      drive: drive.client(() => auth.getAccessToken()), identify: drive.identify,
      accounts,
      withLock: memoryLock,
      diagnostics,
      channel,
    })
    return { auth, service, diagnostics, forget }
  }

  it('a slow startup read never overwrites a connection made meanwhile (init race)', async () => {
    await accounts.connect(alice)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const slowAccounts = { ...accounts, getConnected: async () => (await gate, accounts.getConnected()) }
    const auth = fakeAuth()
    const service = createAccountService({ auth, drive: drive.client(() => auth.getAccessToken()), identify: drive.identify, accounts: slowAccounts, withLock: memoryLock })

    const starting = service.init()
    auth.nextUser = alice
    await service.connect()
    expect(service.getState().status).toBe('connected')

    release()
    await starting
    expect(service.getState().status).toBe('connected')
  })

  it('startup restore is recorded as a no-token loss from startup', async () => {
    await accounts.connect(alice)
    const { service, diagnostics } = tab()
    await service.init()
    expect(service.getState()).toMatchObject({ status: 'needs-auth', reason: 'no-token' })
    expect(diagnostics.recordNeedsAuth).toHaveBeenCalledWith('startup', 'no-token')
  })

  it('two clicks on connect open a single authorization and share the result', async () => {
    const { auth, service } = tab()
    auth.nextUser = alice
    const [a, b] = await Promise.all([service.connect(), service.reauthorize()])
    expect(a).toEqual({ ok: true })
    expect(b).toEqual({ ok: true })
    expect(auth.authorizeCalls).toHaveLength(1)
    expect(drive.appFolders('alice')).toHaveLength(1)
  })

  it('markNeedsAuth keeps the reason and records it; ignored for another account', async () => {
    const { auth, service, diagnostics } = tab()
    auth.nextUser = alice
    await service.connect()
    service.markNeedsAuth('bob', 'expired')
    expect(service.getState().status).toBe('connected')

    service.markNeedsAuth('alice', 'expired')
    expect(service.getState()).toMatchObject({ status: 'needs-auth', reason: 'expired', account: { accountId: 'alice' } })
    expect(diagnostics.recordNeedsAuth).toHaveBeenCalledWith('sync', 'expired')
  })

  it('an insufficient scope during folder setup asks for authorization (reason scope)', async () => {
    const { auth, service, diagnostics } = tab()
    auth.nextUser = alice
    drive.failNext('findAppFolders', new DriveApiError('scope', 403, 'Request had insufficient authentication scopes.'))
    expect((await service.connect()).ok).toBe(false)
    expect(service.getState()).toMatchObject({ status: 'needs-auth', reason: 'scope' })
    expect(diagnostics.recordNeedsAuth).toHaveBeenCalledWith('folder-setup', 'scope')
  })

  it('a 403 permission error during folder setup is an error, not an authorization request', async () => {
    const { auth, service, diagnostics } = tab()
    auth.nextUser = alice
    drive.failNext('findAppFolders', new DriveApiError('permission', 403, 'no'))
    await service.connect()
    expect(service.getState()).toMatchObject({ status: 'error', retryable: false })
    expect(diagnostics.recordNeedsAuth).not.toHaveBeenCalled()
  })

  it('disconnecting in one tab disconnects the same account in the other tabs, without sharing tokens', async () => {
    const newChannel = channelBus()
    const a = tab(newChannel())
    const b = tab(newChannel())
    a.auth.nextUser = alice
    await a.service.connect()
    b.auth.nextUser = alice
    await b.service.connect()

    await a.service.disconnect()
    expect(b.service.getState()).toEqual({ status: 'disconnected' })
    expect(b.forget).toHaveBeenCalled()
    expect(await b.auth.getAccessToken().catch((e: unknown) => e)).toBeInstanceOf(Error)
  })

  it('a disconnect notice for another account, or during a connection, is ignored', async () => {
    const newChannel = channelBus()
    const sender = newChannel()
    const b = tab(newChannel())
    b.auth.nextUser = alice
    await b.service.connect()

    sender.post({ type: 'disconnected', accountId: 'bob' })
    expect(b.service.getState().status).toBe('connected')

    b.auth.nextUser = alice
    const reconnecting = b.service.reauthorize() // state is 'connecting' synchronously
    sender.post({ type: 'disconnected', accountId: 'alice' })
    await reconnecting
    expect(b.service.getState().status).toBe('connected')
  })
})
