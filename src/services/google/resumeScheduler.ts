import { authLossOf } from './driveErrors'
import { AuthServiceUnavailableError } from './serverAuth'

/**
 * Automatic, windowless attempts to get the server sign-in working again
 * (server sign-in only; the GIS flow never retries on its own).
 *
 * - `resume`: the account is in `needs-auth` after a temporary failure
 *   (reason `no-token`): try the session cookie again.
 * - `renew`: the account is connected and its token is about to run out.
 *
 * Rules:
 * - Progressive backoff with jitter and a limit on automatic attempts; a
 *   server's Retry-After is honoured. `auth_busy` (another tab held the
 *   sign-in lock) is not a server failure.
 * - Nothing is tried offline or from a hidden tab: those wait for `online`
 *   or for the tab to be shown (the events call `poke`).
 * - Across tabs, one probe at a time (Web Lock `drivepad:resume-probe`), and
 *   one shared schedule in localStorage, written under a Web Lock. That record
 *   only paces automatic attempts: it is never proof of anything, holds no
 *   token, e-mail or account ID (only a hash of it), expires, and is removed
 *   on success, disconnect, revocation and account change.
 * - After a recovery, the other tabs are told so (`session-available`). They
 *   do not fetch a token because of the message: a tab tries only when it
 *   needs one itself (visible and in `needs-auth`, or its own token is due),
 *   still through the sign-in lock.
 */

export type ResumeKind = 'resume' | 'renew'

export const RESUME_POLICY = {
  /** First wait after a failure; doubles each time. */
  baseDelayMs: 30_000,
  /** Longest wait between two automatic attempts. */
  maxDelayMs: 15 * 60_000,
  /** ±20 % so that tabs and devices do not retry in step. */
  jitter: 0.2,
  /** Failed automatic attempts before they stop (≈ 45 min with the delays above). */
  maxAttempts: 8,
  /** Least time between two attempts of this browser, whatever triggers them. */
  minGapMs: 10_000,
  /** A Retry-After longer than this is capped. */
  maxRetryAfterMs: 60 * 60_000,
  /** The shared record is ignored after this long without being written. */
  stateTtlMs: 2 * 60 * 60_000,
} as const

export const RESUME_PROBE_LOCK = 'drivepad:resume-probe'
export const RESUME_STATE_LOCK = 'drivepad:resume-state'
export const RESUME_STATE_KEY = 'drivepad:auth-backoff'
export const RESUME_CHANNEL = 'drivepad:auth-resume'
const STATE_VERSION = 1

/** Shared between the tabs through localStorage. Never holds credentials or personal data. */
export interface BackoffRecord {
  v: typeof STATE_VERSION
  /** Hash of the account ID: the record of another account is ignored. */
  account: string
  /** Failed attempts in a row. */
  failures: number
  /** Not before this time (except online / user / a peer's success). */
  nextAttemptAt: number
  /** Start of the latest attempt of any tab (minimum gap). */
  lastAttemptAt: number
  /** Automatic attempts used up: only `online`, a click or a success restart them. */
  exhausted: boolean
  /** Ignored after this time. */
  expiresAt: number
}

export interface ResumeChannelMessage {
  type: 'session-available'
  account: string
}

export interface ResumeChannel {
  post(message: ResumeChannelMessage): void
  subscribe(listener: (message: ResumeChannelMessage) => void): () => void
}

export interface ResumeLocks {
  request<T>(name: string, options: { mode: 'exclusive'; ifAvailable?: boolean }, callback: (lock: unknown) => Promise<T>): Promise<T>
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** What triggered an evaluation. `online`, `user` and `peer` may skip the backoff wait (never the minimum gap). */
export type PokeReason = 'startup' | 'state' | 'due' | 'timer' | 'visible' | 'focus' | 'online' | 'peer' | 'user'

export interface ResumeSchedulerDeps {
  locks: ResumeLocks
  /** null (or throwing) where localStorage is unavailable: the schedule then stays in this tab. */
  storage: StorageLike | null
  channel: ResumeChannel | null
  /** The account this tab works with, or null. */
  accountId(): string | null
  /** What, if anything, this tab needs now. */
  needed(): ResumeKind | null
  /** One attempt. Resolves when the sign-in works; throws the error otherwise. */
  attempt(kind: ResumeKind): Promise<void>
  isOnline(): boolean
  isVisible(): boolean
  now?: () => number
  random?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** Hash of the account ID kept in the shared record. */
  hashAccount?: (accountId: string) => Promise<string>
  policy?: Partial<typeof RESUME_POLICY>
}

export type AttemptOutcome = 'ok' | 'lost' | 'busy' | 'temporary' | 'skipped' | 'deferred'

export async function sha256Account(accountId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`drivepad:account:${accountId}`))
  return [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function createResumeScheduler(deps: ResumeSchedulerDeps) {
  const policy = { ...RESUME_POLICY, ...deps.policy }
  const now = deps.now ?? Date.now
  const random = deps.random ?? Math.random
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const hashAccount = deps.hashAccount ?? sha256Account
  const hashes = new Map<string, string>()

  let started = false
  let timer: unknown = null
  let running = false
  let pending: PokeReason | null = null
  /** An `online`/`user`/`peer` poke deferred only by the minimum gap: it stays urgent until an attempt is made. */
  let urgentPending = false
  /** Used when localStorage cannot be: same rules, this tab only. */
  let memory: string | null = null
  let unsubscribe: (() => void) | null = null
  const outcomes: AttemptOutcome[] = []

  async function keyFor(accountId: string): Promise<string> {
    let hash = hashes.get(accountId)
    if (!hash) {
      hash = await hashAccount(accountId)
      hashes.set(accountId, hash)
    }
    return hash
  }

  // ---- shared record ----

  function load(): string | null {
    try {
      return deps.storage ? deps.storage.getItem(RESUME_STATE_KEY) : memory
    } catch {
      return memory
    }
  }

  function save(value: string | null) {
    memory = value
    try {
      if (!deps.storage) return
      if (value === null) deps.storage.removeItem(RESUME_STATE_KEY)
      else deps.storage.setItem(RESUME_STATE_KEY, value)
    } catch {
      // Storage full or blocked: the in-memory copy still paces this tab.
    }
  }

  /** The record of `account`, if valid; anything else (other account, old version, expired, garbled) is ignored. */
  function read(account: string): BackoffRecord | null {
    let value: unknown
    try {
      value = JSON.parse(load() ?? 'null')
    } catch {
      return null
    }
    if (typeof value !== 'object' || value === null) return null
    const r = value as Partial<BackoffRecord>
    const time = now()
    const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
    if (r.v !== STATE_VERSION || r.account !== account) return null
    if (!finite(r.failures) || !Number.isInteger(r.failures) || r.failures < 0 || r.failures > 1000) return null
    if (!finite(r.nextAttemptAt) || !finite(r.lastAttemptAt) || !finite(r.expiresAt) || typeof r.exhausted !== 'boolean') return null
    if (r.expiresAt <= time) return null
    // A date too far ahead (clock change, tampering) must not block retries for long.
    if (r.nextAttemptAt > time + policy.maxRetryAfterMs + policy.maxDelayMs) return null
    return r as BackoffRecord
  }

  /** Read-modify-write of the shared record, under its own lock (never waits for a probe). */
  function update(account: string, change: (current: BackoffRecord | null) => BackoffRecord | null): Promise<BackoffRecord | null> {
    return deps.locks.request(RESUME_STATE_LOCK, { mode: 'exclusive' }, async () => {
      const next = change(read(account))
      save(next ? JSON.stringify({ ...next, expiresAt: now() + policy.stateTtlMs }) : null)
      return next
    })
  }

  const fresh = (account: string): BackoffRecord => ({
    v: STATE_VERSION,
    account,
    failures: 0,
    nextAttemptAt: 0,
    lastAttemptAt: 0,
    exhausted: false,
    expiresAt: 0,
  })

  function delayAfter(failures: number, retryAfterMs: number | null): number {
    const backoff = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, failures - 1))
    const jittered = backoff * (1 + policy.jitter * (2 * random() - 1))
    if (retryAfterMs !== null && retryAfterMs > jittered) {
      // Never earlier than the server asked; spread upwards only.
      return Math.min(policy.maxRetryAfterMs, retryAfterMs) * (1 + policy.jitter * random())
    }
    return jittered
  }

  // ---- timer ----

  function schedule(ms: number) {
    if (timer !== null) clearTimer(timer)
    timer = setTimer(
      () => {
        timer = null
        void evaluate('timer')
      },
      Math.max(0, ms),
    )
  }

  function cancelTimer() {
    if (timer !== null) clearTimer(timer)
    timer = null
  }

  const shortWait = () => policy.minGapMs * (1 + policy.jitter * random())
  /**
   * The minimum gap applies after a failure only. With no failure, a recent
   * attempt is either still running (the probe lock already prevents a second
   * one) or was cut short by a reload: waiting would only delay the user.
   */
  const gapEndOf = (record: BackoffRecord) => (record.failures > 0 ? record.lastAttemptAt + policy.minGapMs : 0)

  // ---- evaluation ----

  async function evaluate(reason: PokeReason): Promise<void> {
    if (!started) return
    if (running) {
      // One more pass after the current one; an urgent reason wins over a routine one.
      if (pending === null || reason === 'online' || reason === 'user' || reason === 'peer') pending = reason
      return
    }
    running = true
    try {
      await evaluateOnce(reason)
    } finally {
      running = false
      const next = pending
      pending = null
      if (next) void evaluate(next)
    }
  }

  async function evaluateOnce(reason: PokeReason): Promise<void> {
    cancelTimer()
    const kind = deps.needed()
    const accountId = deps.accountId()
    if (!kind || !accountId) return
    // Offline or hidden: nothing now; `online` / the tab being shown pokes again.
    if (!deps.isOnline() || !deps.isVisible()) return

    const account = await keyFor(accountId)
    const urgent = reason === 'online' || reason === 'user' || reason === 'peer' || urgentPending
    const record = read(account)
    if (record) {
      if (record.exhausted && !urgent) return
      const gapEnd = gapEndOf(record)
      const earliest = urgent ? gapEnd : Math.max(record.nextAttemptAt, gapEnd)
      if (now() < earliest) {
        if (urgent) urgentPending = true
        return schedule(earliest - now())
      }
    }

    urgentPending = false
    const outcome = await probe(kind, accountId, account, urgent)
    outcomes.push(outcome)
    if (outcome === 'skipped' || outcome === 'deferred' || outcome === 'busy') {
      // Someone else is trying (or the lock was busy): look again a little later.
      // The shared record or a `session-available` message decides then.
      const latest = read(account)
      const at = latest && !latest.exhausted ? Math.max(latest.nextAttemptAt, now() + shortWait()) : now() + shortWait()
      if (!latest?.exhausted) schedule(at - now())
      return
    }
    if (outcome === 'temporary') {
      const latest = read(account)
      if (latest && !latest.exhausted) schedule(latest.nextAttemptAt - now())
    }
  }

  /** One attempt, if no other tab of this browser is making one. */
  function probe(kind: ResumeKind, accountId: string, account: string, urgent: boolean): Promise<AttemptOutcome> {
    return deps.locks.request(RESUME_PROBE_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      if (!lock) return 'skipped'
      // Another tab may have tried (or succeeded) while this one waited for the lock.
      const before = read(account)
      const time = now()
      if (before && time < gapEndOf(before)) return 'deferred'
      if (before && !urgent && (before.exhausted || time < before.nextAttemptAt)) return 'deferred'
      if (deps.needed() !== kind || deps.accountId() !== accountId) return 'deferred'

      await update(account, (current) => ({ ...(current ?? fresh(account)), lastAttemptAt: now() }))
      let error: unknown = null
      try {
        await deps.attempt(kind)
      } catch (caught) {
        error = caught
      }

      if (error === null) {
        // Recovery (or a routine renewal): the schedule ends; other tabs learn the session works.
        const had = read(account)
        await update(account, () => null)
        if (kind === 'resume' || (had?.failures ?? 0) > 0) deps.channel?.post({ type: 'session-available', account })
        return 'ok'
      }
      if (authLossOf(error)) {
        // Not temporary: the user has to act; nothing is retried automatically.
        await update(account, () => null)
        return 'lost'
      }
      if (error instanceof AuthServiceUnavailableError && error.code === 'auth_busy') {
        // The sign-in lock was held by another tab: not a failure of the server.
        return 'busy'
      }
      const retryAfterMs = error instanceof AuthServiceUnavailableError ? error.retryAfterMs : null
      await update(account, (current) => {
        const failures = (current?.failures ?? 0) + 1
        return {
          ...(current ?? fresh(account)),
          failures,
          exhausted: failures >= policy.maxAttempts,
          nextAttemptAt: now() + delayAfter(failures, retryAfterMs),
        }
      })
      return 'temporary'
    })
  }

  return {
    /** Starts handling pokes (call once the startup sign-in work is done). */
    start() {
      if (started) return
      started = true
      unsubscribe =
        deps.channel?.subscribe((message) => {
          const accountId = deps.accountId()
          if (message.type !== 'session-available' || !accountId) return
          void keyFor(accountId).then((account) => {
            // Updates this tab's view only; a token is fetched only if this tab needs one now.
            if (message.account === account) void evaluate('peer')
          })
        }) ?? null
      void evaluate('startup')
    },
    stop() {
      started = false
      urgentPending = false
      cancelTimer()
      unsubscribe?.()
      unsubscribe = null
    },
    /** Something changed (state, network, visibility, token due): look again. */
    poke(reason: PokeReason) {
      void evaluate(reason)
    },
    /**
     * The sign-in works again by another path (a click, the return from
     * Google): the schedule ends and the other tabs are told.
     */
    async succeeded(): Promise<void> {
      const accountId = deps.accountId()
      if (!accountId) return
      const account = await keyFor(accountId)
      await update(account, () => null)
      deps.channel?.post({ type: 'session-available', account })
    },
    /** Disconnect, revocation, account change: the record is removed. */
    async clear(): Promise<void> {
      cancelTimer()
      await deps.locks.request(RESUME_STATE_LOCK, { mode: 'exclusive' }, async () => save(null))
    },
    /** For tests and diagnostics: the record of the current account, if any. */
    async snapshot(): Promise<BackoffRecord | null> {
      const accountId = deps.accountId()
      return accountId ? read(await keyFor(accountId)) : null
    },
    /** For tests: what each attempt ended in. */
    outcomes: () => [...outcomes],
    hasTimer: () => timer !== null,
  }
}

export type ResumeScheduler = ReturnType<typeof createResumeScheduler>

/** BroadcastChannel between the tabs of this origin; null where unsupported. */
export function createBroadcastResumeChannel(name = RESUME_CHANNEL): ResumeChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  const channel = new BroadcastChannel(name)
  return {
    post: (message) => channel.postMessage(message),
    subscribe(listener) {
      const handler = (event: MessageEvent<ResumeChannelMessage>) => {
        if (event.data?.type === 'session-available' && typeof event.data.account === 'string') listener(event.data)
      }
      channel.addEventListener('message', handler)
      return () => channel.removeEventListener('message', handler)
    },
  }
}
