import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountState } from '@/services/google/accountService'
import type { SyncRunResult } from '@/services/sync/syncEngine'
import type { SyncAccountSource } from '@/services/sync/syncScheduler'
import type { DriveAccount } from '@/types/google'
import { createAssetScheduler, WANT_DELAY_MS } from './assetScheduler'
import type { AssetRunOptions, AssetRunResult } from './assetSyncEngine'
import { backgroundDownloadsAllowed } from './networkPolicy'

const idle: AssetRunResult = { status: 'idle', uploaded: 0, downloaded: 0, restored: 0, failed: 0, deferred: 0, retryAt: null, stored: [], message: null }
const notes = (patch: Partial<SyncRunResult> = {}): SyncRunResult => ({ status: 'ok', uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, failed: 0, retryAt: null, message: null, ...patch })

const accountOf = (accountId: string) => ({ accountId, email: `${accountId}@example.com`, displayName: accountId, photoUrl: null, folderId: 'f', folderCheckedAt: 0, connected: true, connectedAt: 0, disconnectedAt: null, linkDecisionAt: 0 }) as DriveAccount
const connected = (id: string): AccountState => ({ status: 'connected', account: accountOf(id), folder: { folderId: 'f', outcome: 'reused', lostFolderId: null, duplicateFolderIds: [] } })

function fakeAccount(initial: AccountState): Pick<SyncAccountSource, 'getState' | 'subscribe'> & { set(next: AccountState): void } {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    getState: () => state,
    subscribe(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    set(next) {
      state = next
      listeners.forEach((l) => l())
    },
  }
}

let runs: { accountId: string; options: AssetRunOptions }[]
let results: AssetRunResult[]
let gate: Promise<void> | null
const engine = {
  async run(accountId: string, options: AssetRunOptions = {}) {
    runs.push({ accountId, options })
    if (gate) await gate
    return results.shift() ?? idle
  },
}

beforeEach(() => {
  vi.useFakeTimers()
  runs = []
  results = []
  gate = null
})
afterEach(() => vi.useRealTimers())

function setup({ online = true, background = true, wanted = [] as string[], account = fakeAccount(connected('alice')) } = {}) {
  const stored: string[][] = []
  const scheduler = createAssetScheduler({
    engine,
    account,
    now: () => Date.now(),
    isOnline: () => online,
    backgroundAllowed: () => background,
    wanted: () => wanted,
    onStored: (ids) => void stored.push([...ids]),
  })
  scheduler.start()
  return { scheduler, account, stored }
}

describe('when images are synced', () => {
  it('after each sync of notes, and never on a timer of its own', async () => {
    const { scheduler } = setup()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(runs).toHaveLength(0)
    scheduler.notesFinished(notes())
    await vi.advanceTimersByTimeAsync(0)
    expect(runs).toEqual([expect.objectContaining({ accountId: 'alice', options: expect.objectContaining({ audit: false, background: true }) })])
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(runs).toHaveLength(1)
  })

  it('with notes sent or received, the daily look at every image may be done', async () => {
    const { scheduler } = setup()
    scheduler.notesFinished(notes({ downloaded: 1 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(runs[0].options.audit).toBe(true)
  })

  it('not after a sync of notes that could not reach Drive', async () => {
    const { scheduler } = setup()
    for (const status of ['offline', 'needs-auth', 'cancelled', 'busy'] as const) scheduler.notesFinished(notes({ status }))
    await vi.advanceTimersByTimeAsync(0)
    expect(runs).toHaveLength(0)
  })

  it('an image on screen that is not here: soon, with the ones on screen first', async () => {
    const { scheduler } = setup({ wanted: ['img-1'] })
    scheduler.want()
    scheduler.want()
    await vi.advanceTimersByTimeAsync(WANT_DELAY_MS)
    expect(runs).toHaveLength(1)
    expect(runs[0].options.wanted).toEqual(['img-1'])
  })

  it('a retry is due: run then, and only then', async () => {
    results = [{ ...idle, status: 'error', failed: 1, retryAt: Date.now() + 30_000 }]
    const { scheduler } = setup()
    scheduler.notesFinished(notes())
    await vi.advanceTimersByTimeAsync(29_000)
    expect(runs).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runs).toHaveLength(2)
  })

  it('offline, or with no account connected: nothing runs', async () => {
    const offline = setup({ online: false })
    offline.scheduler.notesFinished(notes())
    const signedOut = setup({ account: fakeAccount({ status: 'disconnected' } as AccountState) })
    signedOut.scheduler.notesFinished(notes())
    await vi.advanceTimersByTimeAsync(0)
    expect(runs).toHaveLength(0)
  })

  it('runs never overlap: asked during one, one more follows', async () => {
    let release!: () => void
    gate = new Promise((resolve) => (release = resolve))
    const { scheduler } = setup()
    scheduler.notesFinished(notes())
    scheduler.notesFinished(notes())
    scheduler.notesFinished(notes({ uploaded: 1 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(runs).toHaveLength(1)
    gate = null
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(runs).toHaveLength(2)
    expect(runs[1].options.audit).toBe(true)
  })

  it('images that arrived are told, so that the screen shows them', async () => {
    results = [{ ...idle, status: 'ok', downloaded: 1, stored: ['img-1'] }]
    const { scheduler, stored } = setup()
    scheduler.notesFinished(notes())
    await vi.advanceTimersByTimeAsync(0)
    expect(stored).toEqual([['img-1']])
  })
})

describe('another account', () => {
  it('stops the run in progress (its requests too), and its result is not used', async () => {
    let release!: () => void
    gate = new Promise((resolve) => (release = resolve))
    results = [{ ...idle, status: 'ok', stored: ['img-1'], retryAt: Date.now() + 1000 }]
    const { scheduler, account, stored } = setup()
    scheduler.notesFinished(notes())
    await vi.advanceTimersByTimeAsync(0)
    const { signal, shouldContinue } = runs[0].options
    expect(signal?.aborted).toBe(false)

    account.set(connected('bob'))
    expect(signal?.aborted).toBe(true)
    expect(shouldContinue?.()).toBe(false)
    release()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(stored).toEqual([])
    // No retry of Alice's run for Bob.
    expect(runs).toHaveLength(1)
  })

  it('a retry timer of the old account is dropped', async () => {
    results = [{ ...idle, status: 'error', failed: 1, retryAt: Date.now() + 10_000 }]
    const { scheduler, account } = setup()
    scheduler.notesFinished(notes())
    await vi.advanceTimersByTimeAsync(0)
    account.set({ status: 'disconnected' } as AccountState)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(runs).toHaveLength(1)
  })
})

describe('Wi-Fi and mobile data', () => {
  const allowed = (connection: { type?: string; saveData?: boolean } | undefined, touchFirst = false, allowedOnMobileData = false) =>
    backgroundDownloadsAllowed({ allowedOnMobileData, connection, touchFirst })

  it('Wi-Fi or a cable: yes', () => {
    expect(allowed({ type: 'wifi' }, true)).toBe(true)
    expect(allowed({ type: 'ethernet' }, true)).toBe(true)
  })

  it('mobile data, or data saver: no, unless the user allowed it', () => {
    expect(allowed({ type: 'cellular' })).toBe(false)
    expect(allowed({ type: 'wifi', saveData: true })).toBe(false)
    expect(allowed({ type: 'cellular' }, false, true)).toBe(true)
  })

  it('not known (most browsers): a phone or tablet may be on mobile data, a computer is taken as not', () => {
    expect(allowed(undefined, true)).toBe(false)
    expect(allowed(undefined, false)).toBe(true)
    expect(allowed({ type: 'unknown' }, true)).toBe(false)
  })

  it('the run is told whether downloads that are not for the screen may go', async () => {
    const { scheduler } = setup({ background: false })
    scheduler.notesFinished(notes())
    await vi.advanceTimersByTimeAsync(0)
    expect(runs[0].options.background).toBe(false)
  })
})
