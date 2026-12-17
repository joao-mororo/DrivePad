import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { NAVIGATE_FALLBACK_DENYLIST } from '@/services/pwa/navigationDenylist'
import { createAccountsRepository, type AccountsRepository } from '@/services/storage/accountsRepository'
import { FakeDrive, tokenFor } from '@/test/fakeDrive'
import type { DriveUser } from '@/types/google'
import { memoryLock } from '@/utils/lock'
import { createAccountService, type AccountChannelMessage, type AccountState } from './accountService'
import { AuthRequiredError, DriveApiError } from './driveErrors'
import { SERVER_CAPABILITIES, type RevokeOutcome, type ServerAuth } from './serverAuth'
import { createSessionMonitor } from './sessionMonitor'

// The server sign-in seen by the rest of the app. The browser/server protocol
// itself is tested in serverAuth.test.ts and server/auth/handlers.test.ts.

let database: DrivePadDatabase
let accounts: AccountsRepository
let drive: FakeDrive
let alice: DriveUser

/** What the account service sees of the server sign-in. `cookieUser`: the account whose session cookie this browser holds. */
function fakeServerAuth() {
  let current: DriveUser | null = null
  const auth = {
    capabilities: SERVER_CAPABILITIES,
    calls: [] as string[],
    cookieUser: null as DriveUser | null,
    resumeError: null as Error | null,
    logoutError: null as Error | null,
    revokeOutcome: 'revoked' as RevokeOutcome,
    async resume() {
      auth.calls.push('resume')
      if (auth.resumeError) throw auth.resumeError
      if (!auth.cookieUser) throw new AuthRequiredError('no-token')
      current = auth.cookieUser
      return { permissionId: current.permissionId, email: current.emailAddress }
    },
    async getAccessToken() {
      if (!current) throw new AuthRequiredError()
      return tokenFor(current)
    },
    authorize() {
      auth.calls.push('authorize')
      return new Promise<void>(() => {})
    },
    async logoutDevice() {
      auth.calls.push('logout')
      if (auth.logoutError) throw auth.logoutError
      current = null
    },
    async revoke() {
      auth.calls.push('revoke')
      if (auth.revokeOutcome === 'revoked') current = null
      return auth.revokeOutcome
    },
    listSessions: async () => ({ sessions: [], max: 5 }),
    logoutSession: async () => {},
    preload: async () => true,
    hasValidToken: () => current !== null,
    session: () => null,
    subscribe: () => () => {},
    reportRejected: () => ({ stale: false as const, cause: 'rejected' as const }),
    forget() {
      current = null
    },
    async signOut() {
      auth.calls.push('signOut')
    },
    renewSilently: async () => {},
  }
  return auth
}

function setup({ allowFolderCreation = true } = {}) {
  const auth = fakeServerAuth()
  const posted: AccountChannelMessage[] = []
  const service = createAccountService({
    auth: auth as unknown as ServerAuth,
    drive: drive.client(() => auth.getAccessToken()),
    identify: drive.identify,
    accounts,
    withLock: memoryLock,
    channel: { post: (m) => posted.push(m), subscribe: () => {} },
    allowFolderCreation,
  })
  return { auth, service, posted }
}

/** A DrivePad folder created earlier (e.g. with the GIS flow). */
const existingFolder = async (user: DriveUser) => (await drive.client(async () => tokenFor(user)).createAppFolder()).id

beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
  accounts = createAccountsRepository(database)
  drive = new FakeDrive()
  alice = drive.addUser('alice')
})
afterEach(() => database.delete())

const status = (state: AccountState) => state.status

describe('account service with the server sign-in', () => {
  it('back from Google: binds the session, identifies the account and finds the existing folder', async () => {
    const folderId = await existingFolder(alice)
    const { auth, service } = setup({ allowFolderCreation: false })
    auth.cookieUser = alice
    expect(await service.completeServerSignIn('sid-alice-0000000000000')).toEqual({ ok: true })
    const state = service.getState()
    expect(state.status === 'connected' && state.folder).toMatchObject({ folderId, outcome: 'found' })
    expect(drive.appFolders('alice')).toHaveLength(1)
  })

  it('with folder creation off, an account whose folder cannot be seen ends in an error, never a second folder', async () => {
    const { auth, service } = setup({ allowFolderCreation: false })
    auth.cookieUser = alice
    const result = await service.completeServerSignIn('sid')
    expect(result.ok).toBe(false)
    expect(status(service.getState())).toBe('error')
    expect(drive.appFolders('alice')).toHaveLength(0)
  })

  it('init only restores the remembered account; the cookie is tried by the resume scheduler, not here', async () => {
    await accounts.connect(alice)
    const { auth, service } = setup()
    auth.cookieUser = alice
    await service.init()
    expect(status(service.getState())).toBe('needs-auth')
    expect(auth.calls).toEqual([])
  })

  it('silent resume (what the scheduler calls): reconnects without any window', async () => {
    await existingFolder(alice)
    await accounts.connect(alice)
    const { auth, service } = setup()
    auth.cookieUser = alice
    await service.init()
    expect(await service.resumeSilently()).toEqual({ ok: true })
    expect(status(service.getState())).toBe('connected')
    expect(auth.calls).toEqual(['resume'])
  })

  it('silent resume without a server session: needs-auth, still no window, the loss is reported', async () => {
    await accounts.connect(alice)
    const { auth, service } = setup()
    await service.init()
    const result = await service.resumeSilently()
    expect(result.ok === false && result.error).toBeInstanceOf(AuthRequiredError)
    expect(status(service.getState())).toBe('needs-auth')
    expect(auth.calls).toEqual(['resume'])
  })

  it('silent resume with the server unreachable: needs-auth (reason no-token), the error is returned for pacing, nothing lost', async () => {
    await accounts.connect(alice)
    const { auth, service } = setup()
    auth.resumeError = new DriveApiError('server', 503, 'x')
    await service.init()
    const failed = await service.resumeSilently()
    expect(failed.ok === false && failed.error).toBe(auth.resumeError)
    const state = service.getState()
    expect(state.status === 'needs-auth' && state.reason).toBe('no-token')
    auth.resumeError = null
    auth.cookieUser = alice
    await existingFolder(alice)
    expect(await service.resumeSilently()).toEqual({ ok: true })
    expect(status(service.getState())).toBe('connected')
  })

  it('"Renovar"/"Reautorizar": no window while the session works; Google only when it does not', async () => {
    await accounts.connect(alice)
    await existingFolder(alice)
    const { auth, service } = setup()
    await service.init()
    auth.cookieUser = alice
    expect(await service.renew()).toEqual({ ok: true })
    expect(auth.calls).toEqual(['resume'])
    auth.cookieUser = null
    void service.renew()
    await vi.waitFor(() => expect(auth.calls).toContain('authorize'))
  })

  it('disconnect this device: logout only (never revoke), other tabs told it was this device', async () => {
    await existingFolder(alice)
    const { auth, service, posted } = setup()
    auth.cookieUser = alice
    await service.completeServerSignIn('sid')
    expect(await service.disconnectDevice()).toEqual({ ok: true })
    expect(auth.calls).toEqual(['resume', 'logout'])
    expect(posted).toEqual([{ type: 'disconnected', accountId: 'alice', scope: 'device' }])
    expect(service.getState()).toEqual({ status: 'disconnected' })
    expect((await accounts.get('alice'))!.connected).toBe(false)
  })

  it('the old "Desconectar" action also means this device only in server mode', async () => {
    await existingFolder(alice)
    const { auth, service } = setup()
    auth.cookieUser = alice
    await service.completeServerSignIn('sid')
    await service.disconnect()
    expect(auth.calls).toEqual(['resume', 'logout'])
  })

  it('a failed device logout changes nothing', async () => {
    await existingFolder(alice)
    const { auth, service, posted } = setup()
    auth.cookieUser = alice
    await service.completeServerSignIn('sid')
    auth.logoutError = new DriveApiError('network', 0, 'x')
    expect((await service.disconnectDevice()).ok).toBe(false)
    expect(status(service.getState())).toBe('connected')
    expect(posted).toEqual([])
    expect((await accounts.get('alice'))!.connected).toBe(true)
  })

  it('revoke everywhere: only an accepted revocation changes local state', async () => {
    await existingFolder(alice)
    const { auth, service, posted } = setup()
    auth.cookieUser = alice
    await service.completeServerSignIn('sid')
    for (const outcome of ['pending', 'unconfirmed', 'failed'] as const) {
      auth.revokeOutcome = outcome
      const result = await service.revokeEverywhere()
      expect(result.outcome).toBe(outcome)
      expect(result.message).not.toMatch(/revogado em todos/)
      expect(status(service.getState())).toBe('connected')
      expect(posted).toEqual([])
    }
    auth.revokeOutcome = 'revoked'
    expect((await service.revokeEverywhere()).outcome).toBe('revoked')
    expect(posted).toEqual([{ type: 'disconnected', accountId: 'alice', scope: 'global' }])
    expect(service.getState()).toEqual({ status: 'disconnected' })
  })
})

describe('session monitor with silent renewal', () => {
  const connected = { status: 'connected', account: { accountId: 'alice' } } as unknown as AccountState

  function monitorFor() {
    const session = { obtainedAt: 0, usableUntil: 3_540_000 }
    const onRenewalDue = vi.fn()
    const markNeedsAuth = vi.fn()
    const monitor = createSessionMonitor({
      auth: { capabilities: SERVER_CAPABILITIES, session: () => session, subscribe: () => () => {} },
      account: { getState: () => connected, markNeedsAuth },
      now: () => Date.now(),
      onRenewalDue,
    })
    return { monitor, onRenewalDue, markNeedsAuth }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })
  afterEach(() => vi.useRealTimers())

  it('says when renewal is due, never shows the "expiring" warning, makes no request itself', async () => {
    const { monitor, onRenewalDue, markNeedsAuth } = monitorFor()
    monitor.start()
    const phases = new Set<string>()
    monitor.subscribe(() => phases.add(monitor.getPhase()))
    await vi.advanceTimersByTimeAsync(3_540_000 - 5 * 60_000 - 1_000)
    expect(onRenewalDue).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(onRenewalDue).toHaveBeenCalledTimes(1)
    expect(phases.has('expiring')).toBe(false)
    expect(markNeedsAuth).not.toHaveBeenCalled()
    monitor.stop()
  })

  it('while due, keeps telling the scheduler (cheap local check; pacing is the scheduler\'s job)', async () => {
    const { monitor, onRenewalDue } = monitorFor()
    monitor.start()
    await vi.advanceTimersByTimeAsync(3_540_000 - 5 * 60_000 + 1_000)
    const calls = onRenewalDue.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onRenewalDue.mock.calls.length).toBeGreaterThan(calls)
    monitor.stop()
  })
})

describe('service worker navigation fallback', () => {
  // Workbox's NavigationRoute tests the denylist against pathname + search.
  const fallsBack = (pathAndQuery: string) => !NAVIGATE_FALLBACK_DENYLIST.some((re) => re.test(pathAndQuery))

  it('sign-in navigations always reach the network, whatever the query holds', () => {
    for (const url of [
      '/api/auth/start',
      '/api/auth/start?select=1&hint=a%40b.com',
      '/api/auth/start?consent=1&hint=alice@example.com&account=123',
      '/api/auth/callback?code=4/0AeaYSHB.x-y&state=abc',
      '/api/auth/callback?error=access_denied&state=abc',
      '/api/auth/callback?state=a/b.c&code=4/0Ab',
      '/api/auth/token',
    ]) {
      expect(fallsBack(url), url).toBe(false)
    }
  })

  it('the app itself, including the return from Google, still opens offline', () => {
    for (const url of ['/', '/?drivepad_auth=connected&sid=abc', '/?drivepad_auth=error&code=state', '/notes/abc']) {
      expect(fallsBack(url), url).toBe(true)
    }
    expect(fallsBack('/sw.js')).toBe(false)
  })
})
