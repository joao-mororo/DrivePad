import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountState } from '@/services/google/accountService'
import type { DriveAccount } from '@/types/google'
import type { SyncRunResult } from './syncEngine'
import { createSyncScheduler, type SyncAccountSource } from './syncScheduler'

const ok: SyncRunResult = { status: 'ok', uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, failed: 0, retryAt: null, message: null }

function accountOf(accountId: string): DriveAccount {
  return {
    accountId,
    email: `${accountId}@example.com`,
    displayName: accountId,
    photoUrl: null,
    folderId: 'folder',
    folderCheckedAt: 0,
    connected: true,
    connectedAt: 0,
    disconnectedAt: null,
    linkDecisionAt: 0,
  }
}

function fakeAccount(initial: AccountState): SyncAccountSource & { set(next: AccountState): void } {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    getState: () => state,
    subscribe(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    markNeedsAuth(accountId) {
      if (state.status === 'connected' && state.account.accountId === accountId) this.set({ status: 'needs-auth', account: state.account })
    },
    set(next) {
      state = next
      listeners.forEach((l) => l())
    },
  }
}

const connected = (id: string): AccountState => ({
  status: 'connected',
  account: accountOf(id),
  folder: { folderId: 'folder', outcome: 'reused', lostFolderId: null, duplicateFolderIds: [] },
})

let runs: { accountId: string; shouldContinue: () => boolean }[]
let nextResults: SyncRunResult[]
let gate: Promise<void> | null
const engine = {
  async run(accountId: string, shouldContinue: () => boolean = () => true) {
    runs.push({ accountId, shouldContinue })
    if (gate) await gate
    return nextResults.shift() ?? ok
  },
}

beforeEach(() => {
  vi.useFakeTimers()
  runs = []
  nextResults = []
  gate = null
})
afterEach(() => vi.useRealTimers())

const flush = () => vi.advanceTimersByTimeAsync(0)

describe('sync scheduler', () => {
  it('syncs as soon as an account is connected, and not before', async () => {
    const account = fakeAccount({ status: 'needs-auth', account: accountOf('alice') })
    const scheduler = createSyncScheduler({ engine, account, now: Date.now })
    scheduler.start()
    await flush()
    expect(runs).toHaveLength(0)

    account.set(connected('alice'))
    await flush()
    expect(runs.map((r) => r.accountId)).toEqual(['alice'])
    expect(scheduler.getState()).toMatchObject({ running: false, lastResult: ok })
    scheduler.stop()
  })

  it('batches local changes with a debounce', async () => {
    const account = fakeAccount(connected('alice'))
    const scheduler = createSyncScheduler({ engine, account, debounceMs: 2000 })
    scheduler.start()
    await flush()
    runs = []

    scheduler.notifyLocalChange()
    await vi.advanceTimersByTimeAsync(1500)
    scheduler.notifyLocalChange()
    await vi.advanceTimersByTimeAsync(1500)
    expect(runs).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(600)
    expect(runs).toHaveLength(1)
    scheduler.stop()
  })

  it('never overlaps runs: a request during a run causes exactly one more run', async () => {
    const account = fakeAccount(connected('alice'))
    const scheduler = createSyncScheduler({ engine, account })
    let release!: () => void
    gate = new Promise((r) => (release = r))
    scheduler.start()
    await flush()
    expect(runs).toHaveLength(1)

    void scheduler.syncNow()
    void scheduler.syncNow()
    await flush()
    expect(runs).toHaveLength(1) // still the first one
    gate = null
    release()
    await flush()
    expect(runs).toHaveLength(2)
    scheduler.stop()
  })

  it('retries when the backoff expires', async () => {
    const account = fakeAccount(connected('alice'))
    nextResults = [{ ...ok, status: 'error', failed: 1, retryAt: Date.now() + 10_000 }]
    const scheduler = createSyncScheduler({ engine, account, periodMs: 10 * 60_000 })
    scheduler.start()
    await flush()
    expect(runs).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(runs).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(runs).toHaveLength(2)
    scheduler.stop()
  })

  it('pulls periodically only while visible and online', async () => {
    const account = fakeAccount(connected('alice'))
    let visible = false
    const scheduler = createSyncScheduler({ engine, account, periodMs: 60_000, isVisible: () => visible })
    scheduler.start()
    await flush()
    runs = []
    await vi.advanceTimersByTimeAsync(120_000)
    expect(runs).toHaveLength(0)
    visible = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(runs).toHaveLength(1)
    scheduler.stop()
  })

  it('does not try while offline, and syncs when the network returns', async () => {
    const account = fakeAccount(connected('alice'))
    let online = false
    const scheduler = createSyncScheduler({ engine, account, isOnline: () => online })
    scheduler.start()
    await flush()
    expect(runs).toHaveLength(0)
    expect(scheduler.getState().lastResult?.status).toBe('offline')
    online = true
    scheduler.notifyWake()
    await flush()
    expect(runs).toHaveLength(1)
    scheduler.stop()
  })

  it('an expired token moves the account to needs-auth and stops syncing until re-authorized', async () => {
    const account = fakeAccount(connected('alice'))
    nextResults = [{ ...ok, status: 'needs-auth', message: 'A autorização do Google expirou.' }]
    const scheduler = createSyncScheduler({ engine, account })
    scheduler.start()
    await flush()
    expect(account.getState().status).toBe('needs-auth')

    scheduler.notifyLocalChange()
    scheduler.notifyWake()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(runs).toHaveLength(1)

    account.set(connected('alice')) // re-authorized
    await flush()
    expect(runs).toHaveLength(2)
    scheduler.stop()
  })

  it('passes the reason of the loss to the account service', async () => {
    const account = fakeAccount(connected('alice'))
    const mark = vi.spyOn(account, 'markNeedsAuth')
    nextResults = [{ ...ok, status: 'needs-auth', authReason: 'rejected', message: 'x' }]
    const scheduler = createSyncScheduler({ engine, account })
    scheduler.start()
    await flush()
    expect(mark).toHaveBeenCalledWith('alice', 'rejected')
    scheduler.stop()
  })

  it('offline, server or quota results never ask for authorization; the next run retries', async () => {
    const account = fakeAccount(connected('alice'))
    const mark = vi.spyOn(account, 'markNeedsAuth')
    nextResults = [
      { ...ok, status: 'offline', failed: 1, retryAt: 10_000, message: 'Sem conexão com o Google Drive.' },
      { ...ok, status: 'error', failed: 1, retryAt: 20_000, message: 'O Google Drive está indisponível no momento.' },
    ]
    const scheduler = createSyncScheduler({ engine, account, now: () => 0 })
    scheduler.start()
    await flush()
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(runs.length).toBeGreaterThanOrEqual(3)
    expect(mark).not.toHaveBeenCalled()
    expect(account.getState().status).toBe('connected')
    scheduler.stop()
  })

  it('a disconnect or account switch cancels the running sync of the old account', async () => {
    const account = fakeAccount(connected('alice'))
    let release!: () => void
    gate = new Promise((r) => (release = r))
    const scheduler = createSyncScheduler({ engine, account })
    scheduler.start()
    await flush()
    const first = runs[0]
    expect(first.shouldContinue()).toBe(true)

    account.set(connected('bob'))
    expect(first.shouldContinue()).toBe(false) // the engine stops at its next step
    expect(scheduler.getState().lastResult).toBeNull() // alice's status is not shown for bob
    gate = null
    release()
    await flush()
    expect(runs.map((r) => r.accountId)).toEqual(['alice', 'bob'])

    account.set({ status: 'disconnected' })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(runs).toHaveLength(2)
    scheduler.stop()
  })

  it('survives an engine that throws', async () => {
    const account = fakeAccount(connected('alice'))
    const scheduler = createSyncScheduler({
      engine: { run: () => Promise.reject(new Error('boom')) },
      account,
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    scheduler.start()
    await flush()
    expect(scheduler.getState()).toMatchObject({ running: false, lastResult: { status: 'error' } })
    scheduler.stop()
  })
})
