import type { SyncAccountSource } from '@/services/sync/syncScheduler'
import type { SyncRunResult } from '@/services/sync/syncEngine'
import type { AssetRunResult, AssetSyncEngine } from './assetSyncEngine'

export interface AssetSchedulerState {
  running: boolean
  lastResult: AssetRunResult | null
}

interface Options {
  engine: Pick<AssetSyncEngine, 'run'>
  account: Pick<SyncAccountSource, 'getState' | 'subscribe'>
  now?: () => number
  isOnline?: () => boolean
  /** Downloads that are not for the screen may go now (Wi-Fi, or the user allowed mobile data). */
  backgroundAllowed?: () => boolean
  /** Images on screen that are not on this device. */
  wanted?: () => string[]
  /** Images now on this device. */
  onStored?: (assetIds: readonly string[]) => void
  /** Images that turn up unavailable together (a note being opened) go in one run. */
  wantDelayMs?: number
}

export const WANT_DELAY_MS = 300

/**
 * Decides when to sync images (docs/ARCHITECTURE.md §11.8): after each sync of notes, when an image on screen
 * is not here, when the network comes back, and when a retry is due. There is no timer of its own: with nothing
 * pending, a run reads only this device and makes no request. Runs never overlap here; across tabs the engine's
 * lock serializes them. Another account signing in stops the run in progress, request included.
 */
export function createAssetScheduler({
  engine,
  account,
  now = Date.now,
  isOnline = () => true,
  backgroundAllowed = () => true,
  wanted = () => [],
  onStored,
  wantDelayMs = WANT_DELAY_MS,
}: Options) {
  let state: AssetSchedulerState = { running: false, lastResult: null }
  const listeners = new Set<() => void>()
  const setState = (patch: Partial<AssetSchedulerState>) => {
    state = { ...state, ...patch }
    listeners.forEach((l) => l())
  }

  let running: Promise<void> | null = null
  let controller: AbortController | null = null
  let again: { audit: boolean } | null = null
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let wantTimer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | null = null
  let knownAccountId: string | null = null

  const connectedAccountId = (): string | null => {
    const s = account.getState()
    return s.status === 'connected' ? s.account.accountId : null
  }

  function handle(result: AssetRunResult) {
    if (result.status === 'cancelled') return
    setState({ lastResult: result })
    if (result.stored.length > 0) onStored?.(result.stored)
    clearTimeout(retryTimer)
    retryTimer = result.retryAt === null ? undefined : setTimeout(() => void runNow(), Math.max(0, result.retryAt - now()))
  }

  function runNow({ audit = false }: { audit?: boolean } = {}): Promise<void> {
    const accountId = connectedAccountId()
    if (!accountId || !isOnline()) return Promise.resolve()
    if (running) {
      again = { audit: audit || (again?.audit ?? false) }
      return running
    }
    const current = new AbortController()
    controller = current
    running = (async () => {
      setState({ running: true })
      let result: AssetRunResult | null = null
      try {
        result = await engine.run(accountId, {
          signal: current.signal,
          shouldContinue: () => !current.signal.aborted && connectedAccountId() === accountId,
          wanted: wanted(),
          background: backgroundAllowed(),
          audit,
        })
      } catch (error) {
        console.error('Image sync run failed', error)
      }
      // A result for an account that is no longer the connected one is not used.
      if (result && connectedAccountId() === accountId) handle(result)
      running = null
      controller = null
      const next = again
      again = null
      setState({ running: false })
      if (next) void runNow(next)
    })()
    return running
  }

  function onAccountChange() {
    const accountId = connectedAccountId()
    if (accountId === knownAccountId) return
    knownAccountId = accountId
    // Whatever was on its way for the other account stops here.
    controller?.abort()
    again = null
    clearTimeout(retryTimer)
    clearTimeout(wantTimer)
    setState({ lastResult: null })
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    runNow,

    /**
     * A sync of notes finished. Images come after the notes that show them, and never before: a note is
     * never held up by an image. With notes sent or received, the daily look at every image may be done.
     */
    notesFinished(result: SyncRunResult) {
      if (result.status !== 'ok' && result.status !== 'error') return
      void runNow({ audit: result.uploaded + result.downloaded + result.deleted > 0 })
    },

    /** An image on screen is not on this device. */
    want() {
      clearTimeout(wantTimer)
      wantTimer = setTimeout(() => void runNow(), wantDelayMs)
    },

    start() {
      if (unsubscribe) return
      unsubscribe = account.subscribe(onAccountChange)
      knownAccountId = connectedAccountId()
    },

    stop() {
      unsubscribe?.()
      unsubscribe = null
      controller?.abort()
      clearTimeout(retryTimer)
      clearTimeout(wantTimer)
      knownAccountId = null
    },
  }
}

export type AssetScheduler = ReturnType<typeof createAssetScheduler>
