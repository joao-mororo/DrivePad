import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { sessionNoticeFor } from '@/features/authentication/sessionNotice'
import { createAccountsRepository, type AccountsRepository } from '@/services/storage/accountsRepository'
import { createNotesRepository } from '@/services/storage/notesRepository'
import { createSyncEngine } from '@/services/sync/syncEngine'
import { createSyncScheduler } from '@/services/sync/syncScheduler'
import { createSyncStore } from '@/services/sync/syncStore'
import { FakeDrive, tokenFor } from '@/test/fakeDrive'
import { fakeGis } from '@/test/fakeGis'
import type { DriveUser } from '@/types/google'
import { createMemoryLock } from '@/utils/lock'
import { createAccountService } from './accountService'
import { createGisPreloader } from './gisPreload'
import { createGoogleAuth, EXPIRY_MARGIN_MS } from './googleAuth'
import { createSessionMonitor, RENEWAL_LEAD_MS } from './sessionMonitor'

// The whole chain is real (auth, account, monitor, scheduler, engine, queue); only Google is simulated.

const LIFETIME_S = 3599
const USABLE_MS = LIFETIME_S * 1000 - EXPIRY_MARGIN_MS

let database: DrivePadDatabase
let accounts: AccountsRepository
let drive: FakeDrive
let alice: DriveUser
let bob: DriveUser
let stop: (() => void)[]

beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
  accounts = createAccountsRepository(database)
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  bob = drive.addUser('bob')
  stop = []
})
afterEach(async () => {
  stop.forEach((fn) => fn())
  await database.delete()
})

async function connectedApp(popupTimeoutMs = 60_000) {
  const gis = fakeGis()
  const clock = { now: Date.UTC(2026, 11, 15, 12) }
  const now = () => clock.now
  const auth = createGoogleAuth('client-id', { now, loadGis: async () => gis.oauth2, timeoutMs: popupTimeoutMs })
  const api = drive.client(() => auth.getAccessToken())
  const diagnostics = { recordNeedsAuth: vi.fn() }
  const withLock = createMemoryLock()
  const account = createAccountService({ auth, drive: api, identify: drive.identify, accounts, withLock, diagnostics })
  const monitor = createSessionMonitor({ auth, account, now })
  const engine = createSyncEngine({ drive: api, store: createSyncStore(database, now), accounts, withLock })
  const scheduler = createSyncScheduler({ engine, account, now })
  const notes = createNotesRepository(database, now)
  monitor.start()
  scheduler.start()
  stop.push(monitor.stop, scheduler.stop)

  let issued = 0
  const app = {
    gis, clock, auth, account, monitor, scheduler, notes, diagnostics,
    notice: () => sessionNoticeFor(account.getState(), monitor.getPhase()),
    /** Time passes and the monitor's next check runs. */
    advance(ms: number) {
      clock.now += ms
      monitor.check()
    },
    async popup(count: number) {
      await vi.waitFor(() => expect(gis.popups).toHaveLength(count))
    },
    grant: (user: DriveUser) => gis.grant(`${tokenFor(user)}#${++issued}`, LIFETIME_S),
    async idle() {
      await vi.waitFor(() => expect(scheduler.getState().running).toBe(false))
    },
  }
  const connecting = account.connect()
  await app.popup(1)
  app.grant(alice)
  expect(await connecting).toEqual({ ok: true })
  await app.idle()
  return app
}

const creates = (noteId: string) => drive.calls.filter((c) => c.method === 'createNoteFile' && c.args[1] === noteId).length

describe('early warning', () => {
  it('appears 5 minutes before sync would stop, and never opens a popup by itself', async () => {
    const app = await connectedApp()
    app.advance(USABLE_MS - RENEWAL_LEAD_MS - 1)
    expect(app.notice()).toBeNull()
    app.advance(1)
    expect(app.notice()).toBe('expiring')
    expect(app.account.getState().status).toBe('connected')
    expect(app.gis.popups).toHaveLength(1) // only the original connection
  })

  it('a short-lived token does not warn from the start', async () => {
    let time = 0
    const listeners: (() => void)[] = []
    const auth = { session: () => ({ obtainedAt: 0, usableUntil: 240_000 }), subscribe: (l: () => void) => (listeners.push(l), () => {}) }
    const account = { getState: () => ({ status: 'disconnected' as const }), markNeedsAuth: vi.fn() }
    const monitor = createSessionMonitor({ auth, account, now: () => time })
    stop.push(monitor.stop)
    monitor.start()
    expect(monitor.getPhase()).toBe('active')
    time = 120_000
    monitor.check()
    expect(monitor.getPhase()).toBe('expiring')
  })

  it('timers alone (no browser event) reach the warning and the expiry', async () => {
    vi.useFakeTimers()
    try {
      const start = Date.now()
      const auth = { session: () => ({ obtainedAt: start, usableUntil: start + USABLE_MS }), subscribe: () => () => {} }
      const markNeedsAuth = vi.fn()
      const account = { getState: () => ({ status: 'needs-auth' as const, account: { accountId: 'alice' } as never }), markNeedsAuth }
      const monitor = createSessionMonitor({ auth, account })
      monitor.start()
      vi.advanceTimersByTime(USABLE_MS - RENEWAL_LEAD_MS)
      expect(monitor.getPhase()).toBe('expiring')
      vi.advanceTimersByTime(RENEWAL_LEAD_MS)
      expect(markNeedsAuth).toHaveBeenCalledExactlyOnceWith('alice', 'expired', 'expiry-check')
      expect(vi.getTimerCount()).toBe(0)
      monitor.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('renewal before the expiry', () => {
  it('keeps the account connected, reuses the consent and clears the warning', async () => {
    const app = await connectedApp()
    app.advance(USABLE_MS - 60_000)
    const statuses: string[] = []
    app.account.subscribe(() => statuses.push(app.account.getState().status))

    const renewal = app.account.renew()
    await app.popup(2)
    expect(app.gis.popups[1].overrides).toEqual({ prompt: '', login_hint: 'alice@example.com' })
    app.grant(alice)
    expect(await renewal).toEqual({ ok: true })

    expect(statuses).toEqual([]) // never left `connected`: a running sync is not cancelled
    expect(app.notice()).toBeNull()
    app.advance(120_000) // past the old token's end
    expect(app.account.getState().status).toBe('connected')
    expect(await app.auth.getAccessToken()).toBe('token:alice#2')
    expect(app.diagnostics.recordNeedsAuth).not.toHaveBeenCalled()
  })

  it('two clicks open one popup', async () => {
    const app = await connectedApp()
    app.advance(USABLE_MS - 60_000)
    const clicks = [app.account.renew(), app.account.renew()]
    await app.popup(2)
    app.grant(alice)
    expect(await Promise.all(clicks)).toEqual([{ ok: true }, { ok: true }])
    expect(app.gis.popups).toHaveLength(2)
  })

  it.each([
    ['popup_closed', 'fechada'],
    ['popup_failed_to_open', 'bloqueou'],
  ] as const)('%s: says why, keeps syncing with the current token, and can be retried', async (type, text) => {
    const app = await connectedApp()
    app.advance(USABLE_MS - 60_000)
    const attempt = app.account.renew()
    await app.popup(2)
    app.gis.close(type)
    expect(await attempt).toMatchObject({ ok: false, message: expect.stringContaining(text) })
    expect(app.notice()).toBe('expiring')

    const note = await app.notes.create({ content: 'ainda sincroniza', accountId: 'alice' })
    await app.scheduler.syncNow()
    expect(drive.noteFile(note.id)?.content).toBe('ainda sincroniza')

    const retry = app.account.renew()
    await app.popup(3)
    app.grant(alice)
    expect(await retry).toEqual({ ok: true })
  })

  it('no answer from Google: gives up after the timeout and allows another try', async () => {
    const app = await connectedApp(50)
    app.advance(USABLE_MS - 60_000)
    expect(await app.account.renew()).toMatchObject({ ok: false, message: expect.stringContaining('não foi concluída') })
    expect(app.account.getState().status).toBe('connected')
  })

  it("another account's token is refused and never reaches the sync", async () => {
    const app = await connectedApp()
    app.advance(USABLE_MS - 60_000)
    const renewal = app.account.renew()
    await app.popup(2)
    app.grant(bob)
    expect(await renewal).toMatchObject({ ok: false, message: expect.stringContaining('alice@example.com') })
    expect(await app.auth.getAccessToken()).toBe('token:alice#1')
    expect(app.account.getState()).toMatchObject({ status: 'connected', account: { accountId: 'alice' } })
  })

  it('a token that runs out while the popup is open still ends connected', async () => {
    const app = await connectedApp()
    app.advance(USABLE_MS - 1000)
    const renewal = app.account.renew()
    await app.popup(2)
    app.advance(2000)
    expect(app.account.getState().status).toBe('needs-auth')
    app.grant(alice)
    expect(await renewal).toEqual({ ok: true })
    expect(app.account.getState().status).toBe('connected')
  })
})

describe('the warning is ignored and the token expires', () => {
  it('pauses, keeps everything, and one renewal resumes the queue exactly once', async () => {
    const app = await connectedApp()
    const edited = await app.notes.create({ title: 'Editada', content: 'v1', accountId: 'alice' })
    await app.scheduler.syncNow()
    expect(creates(edited.id)).toBe(1)

    app.advance(USABLE_MS - 60_000)
    expect(app.notice()).toBe('expiring')
    app.advance(60_000)
    expect(app.notice()).toBe('paused')
    expect(app.diagnostics.recordNeedsAuth).toHaveBeenCalledExactlyOnceWith('expiry-check', 'expired')

    // Editing goes on; nothing is sent and nothing is lost.
    const callsBefore = drive.calls.length
    await app.notes.updateContent(edited.id, 'v2')
    const created = await app.notes.create({ title: 'Nova', content: 'nova', accountId: 'alice' })
    await app.scheduler.syncNow()
    expect(drive.calls).toHaveLength(callsBefore)
    expect(await database.syncQueue.toArray()).toMatchObject([
      { status: 'pending', retryCount: 0 },
      { status: 'pending', retryCount: 0 },
    ])

    const clicks = [app.account.renew(), app.account.renew()]
    await app.popup(2)
    expect(app.gis.popups[1].overrides).toEqual({ prompt: '', login_hint: 'alice@example.com' })
    app.grant(alice)
    expect(await Promise.all(clicks)).toEqual([{ ok: true }, { ok: true }])

    // No explicit sync here: it resumes by itself.
    await vi.waitFor(async () => expect(await database.syncQueue.count()).toBe(0))
    await app.idle()
    expect(drive.noteFile(edited.id)?.content).toBe('v2')
    expect(drive.noteFile(created.id)?.content).toBe('nova')
    expect([creates(edited.id), creates(created.id)]).toEqual([1, 1])
    expect(await database.notes.count()).toBe(2)
    expect(app.notice()).toBeNull()
  })

  it('a closed popup leaves it paused with the queue intact', async () => {
    const app = await connectedApp()
    app.advance(USABLE_MS)
    await app.notes.create({ content: 'x', accountId: 'alice' })
    const attempt = app.account.renew()
    await app.popup(2)
    app.gis.close()
    expect((await attempt).ok).toBe(false)
    expect(app.notice()).toBe('paused')
    expect(await database.syncQueue.toArray()).toMatchObject([{ status: 'pending', retryCount: 0 }])
  })

  it('opening the app without a token is not announced as a pause', () => {
    const account = { status: 'needs-auth' as const, account: {} as never, reason: 'no-token' as const }
    expect(sessionNoticeFor(account, 'none')).toBeNull()
  })
})

describe('opening the app again', () => {
  it('the script is ready before the click: "Renovar" opens the window at once, and sync resumes', async () => {
    const first = await connectedApp()
    // A new page: the account is remembered, the token is not.
    const gis = fakeGis()
    const loadGis = vi.fn(async () => gis.oauth2)
    const auth = createGoogleAuth('client-id', { loadGis })
    const account = createAccountService({ auth, drive: drive.client(() => auth.getAccessToken()), identify: drive.identify, accounts, withLock: createMemoryLock() })
    const preloader = createGisPreloader({ auth, account, isOnline: () => true })
    preloader.start()
    stop.push(preloader.stop)
    expect(loadGis).not.toHaveBeenCalled() // the account is not known yet
    await account.init()
    expect(account.getState()).toMatchObject({ status: 'needs-auth', reason: 'no-token' })
    await vi.waitFor(() => expect(loadGis).toHaveBeenCalledTimes(1))
    expect(gis.popups).toHaveLength(0) // loaded, never opened

    const renewal = account.renew() // the click
    expect(gis.popups).toHaveLength(1)
    expect(gis.popups[0].overrides).toEqual({ prompt: '', login_hint: alice.emailAddress })
    gis.grant(`${tokenFor(alice)}#new`, LIFETIME_S)
    expect(await renewal).toEqual({ ok: true })
    expect(account.getState().status).toBe('connected')
    expect(loadGis).toHaveBeenCalledTimes(1)
    void first
  })
})
