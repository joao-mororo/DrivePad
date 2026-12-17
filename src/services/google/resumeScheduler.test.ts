import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthRequiredError, DriveApiError } from './driveErrors'
import {
  createResumeScheduler,
  RESUME_POLICY,
  RESUME_STATE_KEY,
  type ResumeChannelMessage,
  type ResumeKind,
  type ResumeLocks,
  type ResumeSchedulerDeps,
  sha256Account,
} from './resumeScheduler'
import { AuthServiceUnavailableError } from './serverAuth'

// One browser: Web Locks, localStorage and BroadcastChannel shared by its tabs.
function fakeBrowser() {
  const held = new Set<string>()
  const queues = new Map<string, (() => void)[]>()
  const locks: ResumeLocks = {
    request(name, options, callback) {
      if (options.ifAvailable && held.has(name)) return callback(null)
      return new Promise((resolve, reject) => {
        const run = () => {
          held.add(name)
          Promise.resolve()
            .then(() => callback({ name }))
            .then(resolve, reject)
            .finally(() => {
              held.delete(name)
              queues.get(name)?.shift()?.()
            })
        }
        if (!held.has(name)) return run()
        const queue = queues.get(name) ?? []
        queues.set(name, queue)
        queue.push(run)
      })
    },
  }
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  }
  const listeners = new Set<{ tab: number; fn: (m: ResumeChannelMessage) => void }>()
  const posted: ResumeChannelMessage[] = []
  const channelFor = (tab: number) => ({
    post(message: ResumeChannelMessage) {
      posted.push(message)
      // Like BroadcastChannel: delivered later, to the other tabs only.
      for (const l of listeners) if (l.tab !== tab) queueMicrotask(() => l.fn(message))
    },
    subscribe(fn: (m: ResumeChannelMessage) => void) {
      const entry = { tab, fn }
      listeners.add(entry)
      return () => void listeners.delete(entry)
    },
  })
  return { locks, storage, store, channelFor, posted }
}

type Result = 'ok' | 'down' | 'lost' | 'busy' | { retryAfterMs: number } | 'hang'

let browser: ReturnType<typeof fakeBrowser>
let tabCount = 0

/** One tab: its needs and its attempts are scripted. */
function tab(
  options: {
    kind?: ResumeKind | null
    account?: string | null
    visible?: boolean
    online?: boolean
    random?: () => number
    storage?: ResumeSchedulerDeps['storage']
    hash?: (account: string) => Promise<string>
  } = {},
) {
  const id = ++tabCount
  const t = {
    kind: (options.kind === undefined ? 'resume' : options.kind) as ResumeKind | null,
    account: options.account === undefined ? 'alice' : options.account,
    visible: options.visible ?? true,
    online: options.online ?? true,
    next: 'down' as Result,
    attempts: [] as number[],
    release: null as (() => void) | null,
  }
  const scheduler = createResumeScheduler({
    locks: browser.locks,
    storage: options.storage === undefined ? browser.storage : options.storage,
    channel: browser.channelFor(id),
    accountId: () => t.account,
    needed: () => t.kind,
    async attempt() {
      t.attempts.push(Date.now())
      const result = t.next
      if (result === 'ok') {
        t.kind = null
        return
      }
      if (result === 'hang') return new Promise<void>((resolve) => (t.release = resolve))
      if (result === 'lost') throw new AuthRequiredError('rejected')
      if (result === 'busy') throw new AuthServiceUnavailableError('auth_busy')
      if (result === 'down') throw new DriveApiError('server', 503, 'down')
      throw new AuthServiceUnavailableError('upstream_unavailable', 503, result.retryAfterMs)
    },
    isOnline: () => t.online,
    isVisible: () => t.visible,
    random: options.random ?? (() => 0.5),
    hashAccount: options.hash ?? (async (account) => `h:${account}`),
  })
  return Object.assign(t, { scheduler })
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const record = () => JSON.parse(browser.store.get(RESUME_STATE_KEY) ?? 'null')
const P = RESUME_POLICY

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  browser = fakeBrowser()
})
afterEach(() => vi.useRealTimers())

describe('backoff', () => {
  it('waits 30 s, 1, 2, 4, 8, 15, 15 min between failures, then stops after 8 attempts', async () => {
    const a = tab()
    a.scheduler.start()
    await flush()
    const expected = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]
    for (const wait of expected) {
      await advance(wait - 1)
      const before = a.attempts.length
      await advance(1)
      expect(a.attempts.length).toBe(before + 1)
    }
    expect(a.attempts).toHaveLength(P.maxAttempts)
    expect(record()).toMatchObject({ failures: 8, exhausted: true })
    await advance(3 * 60 * 60_000)
    expect(a.attempts).toHaveLength(8) // no timer keeps running
    expect(a.scheduler.hasTimer()).toBe(false)
  })

  it('ordinary pokes (focus, state, token due) never shorten the wait', async () => {
    const a = tab()
    a.scheduler.start()
    await flush()
    for (const reason of ['focus', 'visible', 'state', 'due', 'timer'] as const) {
      a.scheduler.poke(reason)
      await advance(1_000)
    }
    expect(a.attempts).toHaveLength(1)
    await advance(30_000)
    expect(a.attempts).toHaveLength(2)
  })

  it('jitter spreads the delay by ±20 %', async () => {
    const low = tab({ random: () => 0 })
    low.scheduler.start()
    await flush()
    expect(record().nextAttemptAt - Date.now()).toBe(24_000)
    browser = fakeBrowser()
    const high = tab({ random: () => 1 })
    high.scheduler.start()
    await flush()
    expect(record().nextAttemptAt - Date.now()).toBe(36_000)
  })

  it('Retry-After from the server is honoured (never earlier), and capped at 1 h', async () => {
    const a = tab()
    a.next = { retryAfterMs: 300_000 }
    a.scheduler.start()
    await flush()
    await advance(299_000)
    expect(a.attempts).toHaveLength(1)
    a.next = { retryAfterMs: 10 * 60 * 60_000 }
    await advance(1_000 + 0.1 * 300_000)
    expect(a.attempts).toHaveLength(2)
    expect(record().nextAttemptAt - Date.now()).toBeLessThanOrEqual(P.maxRetryAfterMs * (1 + P.jitter))
  })

  it('auth_busy (the sign-in lock was held by another tab) is not a server failure', async () => {
    const a = tab()
    a.next = 'busy'
    a.scheduler.start()
    await flush()
    expect(record()?.failures ?? 0).toBe(0)
    await advance(P.minGapMs * 1.2)
    expect(a.attempts.length).toBeGreaterThanOrEqual(2)
    expect(record()?.failures ?? 0).toBe(0)
  })

  it('a lost authorization ends the schedule; nothing is retried automatically', async () => {
    const a = tab()
    a.next = 'lost'
    a.scheduler.start()
    await flush()
    a.kind = null // the account is in needs-auth (rejected): nothing to do automatically
    expect(browser.store.has(RESUME_STATE_KEY)).toBe(false)
    await advance(60 * 60_000)
    expect(a.attempts).toHaveLength(1)
  })

  it('success removes the record', async () => {
    const a = tab()
    a.scheduler.start()
    await flush()
    a.next = 'ok'
    await advance(30_000)
    expect(browser.store.has(RESUME_STATE_KEY)).toBe(false)
  })
})

describe('network and visibility', () => {
  it('offline: nothing is tried; back online: one attempt right away', async () => {
    const a = tab({ online: false })
    a.scheduler.start()
    await advance(10 * 60_000)
    expect(a.attempts).toEqual([])
    a.online = true
    a.scheduler.poke('online')
    await flush()
    expect(a.attempts).toHaveLength(1)
  })

  it('back online skips the backoff wait but not the minimum gap', async () => {
    const a = tab()
    a.scheduler.start()
    await flush()
    await advance(120_000 + 60_000) // after 3 failures; next one is 2 min away
    expect(a.attempts).toHaveLength(3)
    a.scheduler.poke('online')
    await flush()
    expect(a.attempts).toHaveLength(4)
    a.scheduler.poke('online')
    a.scheduler.poke('online')
    await advance(P.minGapMs - 1)
    expect(a.attempts).toHaveLength(4)
  })

  it('back online within the minimum gap: tried when the gap ends, not after the whole backoff', async () => {
    const a = tab()
    a.scheduler.start()
    await flush() // failure: next in 30 s
    await advance(3_000)
    a.scheduler.poke('online')
    await advance(P.minGapMs - 3_000 - 1)
    expect(a.attempts).toHaveLength(1)
    await advance(1)
    expect(a.attempts).toHaveLength(2)
    // A routine poke meanwhile does not turn it back into a 30 s wait.
  })

  it('a recent attempt without any failure (a page reloaded mid-attempt) does not delay the next one', async () => {
    browser.store.set(
      RESUME_STATE_KEY,
      JSON.stringify({ v: 1, account: 'h:alice', failures: 0, nextAttemptAt: 0, lastAttemptAt: Date.now() - 300, exhausted: false, expiresAt: Date.now() + P.stateTtlMs }),
    )
    const a = tab()
    a.scheduler.start()
    await flush()
    expect(a.attempts).toHaveLength(1)
  })

  it('hidden tab: nothing is tried until it is shown', async () => {
    const a = tab({ visible: false })
    a.scheduler.start()
    await advance(10 * 60_000)
    expect(a.attempts).toEqual([])
    a.visible = true
    a.scheduler.poke('visible')
    await flush()
    expect(a.attempts).toHaveLength(1)
  })

  it('after the limit: back online gives one more attempt; the limit holds otherwise', async () => {
    const a = tab()
    a.scheduler.start()
    await advance(60 * 60_000)
    expect(a.attempts).toHaveLength(8)
    a.scheduler.poke('focus')
    await flush()
    expect(a.attempts).toHaveLength(8)
    a.scheduler.poke('online')
    await flush()
    expect(a.attempts).toHaveLength(9)
    await advance(60 * 60_000)
    expect(a.attempts).toHaveLength(9)
  })

  it('the limit lasts while the record is valid (2 h after the last attempt); then only an event starts a new cycle', async () => {
    const a = tab()
    a.scheduler.start()
    await advance(60 * 60_000)
    expect(a.attempts).toHaveLength(8)
    await advance(P.stateTtlMs)
    expect(a.attempts).toHaveLength(8) // no timer ever wakes it up
    a.scheduler.poke('focus')
    await flush()
    expect(a.attempts).toHaveLength(9)
    expect(record().failures).toBe(1)
  })
})

describe('tabs of the same browser', () => {
  it('a failure in one tab paces the others: one attempt per step for the whole browser', async () => {
    const a = tab()
    const b = tab()
    const c = tab()
    for (const t of [a, b, c]) t.scheduler.start()
    await flush()
    expect(a.attempts.length + b.attempts.length + c.attempts.length).toBe(1)
    await advance(30_000 + 2_000)
    expect(a.attempts.length + b.attempts.length + c.attempts.length).toBe(2)
    await advance(60_000)
    expect(a.attempts.length + b.attempts.length + c.attempts.length).toBe(3)
  })

  it('while one tab probes, another one does not (Web Lock, ifAvailable)', async () => {
    const a = tab()
    const b = tab()
    a.next = 'hang'
    a.scheduler.start()
    await flush()
    b.scheduler.start()
    b.scheduler.poke('online')
    await advance(5_000)
    expect(a.attempts).toHaveLength(1)
    expect(b.attempts).toHaveLength(0)
    a.release!()
    await flush()
  })

  it('a recovery tells the others, which do NOT all fetch a token: only a visible tab that needs one does', async () => {
    const a = tab()
    const visibleNeedsAuth = tab()
    const hiddenNeedsAuth = tab({ visible: false })
    const connected = tab({ kind: null })
    for (const t of [a, visibleNeedsAuth, hiddenNeedsAuth, connected]) t.scheduler.start()
    await flush()
    const failedTab = [a, visibleNeedsAuth].find((t) => t.attempts.length === 1)!
    failedTab.next = 'ok'
    visibleNeedsAuth.next = 'ok'
    await advance(30_000 + 2_000)
    await flush()
    expect(browser.posted).toEqual([{ type: 'session-available', account: 'h:alice' }])
    expect(hiddenNeedsAuth.attempts).toEqual([])
    expect(connected.attempts).toEqual([])
    // The visible tab in needs-auth gets its own token once (through the sign-in lock), not more.
    const visibleTotal = a.attempts.length + visibleNeedsAuth.attempts.length
    expect(visibleTotal).toBeLessThanOrEqual(3)
    hiddenNeedsAuth.next = 'ok'
    hiddenNeedsAuth.visible = true
    hiddenNeedsAuth.scheduler.poke('visible')
    await flush()
    expect(hiddenNeedsAuth.attempts).toHaveLength(1) // only when it needs it: shown again
  })

  it('a routine renewal success (no failures before) is not announced', async () => {
    const a = tab({ kind: 'renew' })
    a.next = 'ok'
    a.scheduler.start()
    await flush()
    expect(a.attempts).toHaveLength(1)
    expect(browser.posted).toEqual([])
  })
})

describe('the shared record', () => {
  it('holds no token, e-mail or account ID; only a hash, a version and an expiry', async () => {
    const a = tab({ account: 'pid-123-alice', hash: sha256Account })
    a.scheduler.start()
    await vi.waitFor(() => expect(browser.store.has(RESUME_STATE_KEY)).toBe(true))
    const raw = browser.store.get(RESUME_STATE_KEY)!
    expect(raw).not.toContain('pid-123-alice')
    expect(raw).not.toMatch(/token|@|rt-|at-/i)
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['account', 'exhausted', 'expiresAt', 'failures', 'lastAttemptAt', 'nextAttemptAt', 'v'])
    expect(JSON.parse(raw)).toMatchObject({ v: 1, account: await sha256Account('pid-123-alice') })
    const expiry = JSON.parse(raw).expiresAt - Date.now()
    expect(expiry).toBeGreaterThan(P.stateTtlMs - 1_000)
    expect(expiry).toBeLessThanOrEqual(P.stateTtlMs)
  })

  it('a record of another account, another version, expired or garbled is ignored', async () => {
    const future = Date.now() + 10 * 60_000
    const base = { v: 1, account: 'h:alice', failures: 5, nextAttemptAt: future, lastAttemptAt: Date.now(), exhausted: false, expiresAt: future }
    for (const bad of [
      { ...base, account: 'h:bob' },
      { ...base, v: 2 },
      { ...base, expiresAt: Date.now() - 1 },
      { ...base, failures: -1 },
      { ...base, nextAttemptAt: Date.now() + 100 * 60 * 60_000 },
      'not json',
    ]) {
      browser = fakeBrowser()
      browser.store.set(RESUME_STATE_KEY, typeof bad === 'string' ? bad : JSON.stringify(bad))
      const a = tab()
      a.scheduler.start()
      await flush()
      expect(a.attempts).toHaveLength(1)
      a.scheduler.stop()
    }
  })

  it('a valid record of this account is followed (a new tab does not start over)', async () => {
    const future = Date.now() + 10 * 60_000
    browser.store.set(
      RESUME_STATE_KEY,
      JSON.stringify({ v: 1, account: 'h:alice', failures: 5, nextAttemptAt: future, lastAttemptAt: Date.now(), exhausted: false, expiresAt: Date.now() + P.stateTtlMs }),
    )
    const a = tab()
    a.scheduler.start()
    await advance(10 * 60_000 - 1)
    expect(a.attempts).toEqual([])
    await advance(1)
    expect(a.attempts).toHaveLength(1)
    expect(record().failures).toBe(6)
  })

  it('clear() (disconnect, revocation, account change) removes it; succeeded() too, and tells the other tabs', async () => {
    const a = tab()
    a.scheduler.start()
    await flush()
    expect(browser.store.has(RESUME_STATE_KEY)).toBe(true)
    await a.scheduler.clear()
    expect(browser.store.has(RESUME_STATE_KEY)).toBe(false)
    a.scheduler.poke('online')
    await flush()
    expect(browser.store.has(RESUME_STATE_KEY)).toBe(true)
    await a.scheduler.succeeded()
    expect(browser.store.has(RESUME_STATE_KEY)).toBe(false)
    expect(browser.posted).toEqual([{ type: 'session-available', account: 'h:alice' }])
  })

  it('without usable localStorage, the same rules apply within the tab', async () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    }
    const a = tab({ storage: broken })
    a.scheduler.start()
    await flush()
    await advance(29_000)
    expect(a.attempts).toHaveLength(1)
    await advance(1_000)
    expect(a.attempts).toHaveLength(2)
  })

  it('nothing is done without an account or when nothing is needed', async () => {
    const a = tab({ account: null })
    const b = tab({ kind: null })
    a.scheduler.start()
    b.scheduler.start()
    await advance(60 * 60_000)
    expect(a.attempts).toEqual([])
    expect(b.attempts).toEqual([])
    expect(browser.store.size).toBe(0)
  })
})
