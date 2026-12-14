import type { AccountState } from '@/services/google/accountService'
import type { AuthLossReason } from '@/services/google/driveErrors'
import type { SyncEngine, SyncRunResult } from './syncEngine'

/** What the scheduler needs from the account service. */
export interface SyncAccountSource {
  getState(): AccountState
  subscribe(listener: () => void): () => void
  /** The token was rejected during a sync: ask the user to authorize again. */
  markNeedsAuth(accountId: string, reason?: AuthLossReason): void
}

export interface SyncSchedulerState {
  running: boolean
  /** Result of the last finished run (null before the first one, or after the account changed). */
  lastResult: SyncRunResult | null
  /** When the last run finished with status `ok`. */
  lastSuccessAt: number | null
}

interface Options {
  engine: Pick<SyncEngine, 'run'>
  account: SyncAccountSource
  now?: () => number
  /** Wait after a local change, so typing is sent in batches. */
  debounceMs?: number
  /** Periodic pull of remote changes while the app is visible. */
  periodMs?: number
  isVisible?: () => boolean
  isOnline?: () => boolean
}

export const SYNC_DEBOUNCE_MS = 2_000
export const SYNC_PERIOD_MS = 60_000

/**
 * Decides *when* to sync (docs/ARCHITECTURE.md §8.3): on connection, after
 * local changes (debounced), when the network comes back or the app becomes
 * visible, periodically while visible, and when a backoff expires. Runs never
 * overlap here; across tabs the engine's lock serializes them. Never throws
 * and never blocks editing.
 */
export function createSyncScheduler({
  engine,
  account,
  now = Date.now,
  debounceMs = SYNC_DEBOUNCE_MS,
  periodMs = SYNC_PERIOD_MS,
  isVisible = () => true,
  isOnline = () => true,
}: Options) {
  let state: SyncSchedulerState = { running: false, lastResult: null, lastSuccessAt: null }
  const listeners = new Set<() => void>()
  const setState = (patch: Partial<SyncSchedulerState>) => {
    state = { ...state, ...patch }
    listeners.forEach((l) => l())
  }

  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let periodicTimer: ReturnType<typeof setInterval> | undefined
  let unsubscribe: (() => void) | null = null
  let running: Promise<void> | null = null
  let again = false
  let knownAccountId: string | null = null

  const connectedAccountId = (): string | null => {
    const s = account.getState()
    return s.status === 'connected' ? s.account.accountId : null
  }

  function clearTimers() {
    clearTimeout(debounceTimer)
    clearTimeout(retryTimer)
    debounceTimer = retryTimer = undefined
  }

  function handle(accountId: string, result: SyncRunResult) {
    if (result.status === 'cancelled') return
    setState({ lastResult: result, ...(result.status === 'ok' ? { lastSuccessAt: now() } : {}) })
    if (result.status === 'needs-auth') account.markNeedsAuth(accountId, result.authReason)
    if (result.retryAt !== null) {
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => void syncNow(), Math.max(0, result.retryAt - now()))
    }
  }

  /** Runs a sync now (or right after the current one). Resolves when done. */
  function syncNow(): Promise<void> {
    clearTimeout(debounceTimer)
    const accountId = connectedAccountId()
    if (!accountId) return Promise.resolve()
    if (running) {
      again = true
      return running
    }
    if (!isOnline()) {
      setState({ lastResult: { ...emptyResult(), status: 'offline', message: 'Sem conexão com a internet.' } })
      return Promise.resolve()
    }
    running = (async () => {
      setState({ running: true })
      let result: SyncRunResult
      try {
        result = await engine.run(accountId, () => connectedAccountId() === accountId)
      } catch (error) {
        console.error('Sync run failed', error)
        result = { ...emptyResult(), status: 'error', message: 'Erro inesperado na sincronização.' }
      }
      // A result for an account that is no longer the connected one is not shown.
      if (connectedAccountId() === accountId) handle(accountId, result)
      const rerun = again
      running = null
      again = false
      setState({ running: false })
      // Requested during the run (local change, wake-up, account switch): one more pass.
      if (rerun) void syncNow()
    })()
    return running
  }

  function onAccountChange() {
    const accountId = connectedAccountId()
    if (accountId === knownAccountId) return
    if (knownAccountId !== null) setState({ lastResult: null, lastSuccessAt: null }) // never show another account's status
    knownAccountId = accountId
    clearTimers()
    if (accountId) void syncNow()
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    syncNow,

    /** A note changed locally: sync soon, batching bursts of typing. */
    notifyLocalChange() {
      if (!connectedAccountId()) return
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => void syncNow(), debounceMs)
    },

    /** Network back, or the app became visible: look for remote changes now. */
    notifyWake() {
      if (isVisible() && isOnline()) void syncNow()
    },

    start() {
      if (unsubscribe) return
      unsubscribe = account.subscribe(onAccountChange)
      periodicTimer = setInterval(() => {
        if (isVisible() && isOnline()) void syncNow()
      }, periodMs)
      onAccountChange()
    },

    stop() {
      unsubscribe?.()
      unsubscribe = null
      clearInterval(periodicTimer)
      clearTimers()
      knownAccountId = null
    },
  }
}

function emptyResult(): SyncRunResult {
  return { status: 'ok', uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, failed: 0, retryAt: null, message: null }
}

export type SyncScheduler = ReturnType<typeof createSyncScheduler>
