import type { AccountService } from './accountService'
import type { GoogleAuth } from './googleAuth'

/** How long before sync would stop the user is told to renew. */
export const RENEWAL_LEAD_MS = 5 * 60_000
/** Longest wait between checks, so waking from sleep is noticed even without a browser event. */
const MAX_WAIT_MS = 30_000

/**
 * - `none`: no usable token (disconnected, or waiting for authorization).
 * - `active`: the token is good for a while.
 * - `expiring`: the token runs out soon; renewing now avoids any pause.
 */
export type SessionPhase = 'none' | 'active' | 'expiring'

interface Options {
  auth: Pick<GoogleAuth, 'session' | 'subscribe'> | null
  account: Pick<AccountService, 'getState' | 'markNeedsAuth'>
  now?: () => number
  leadMs?: number
}

/**
 * Watches the lifetime of the Google token. It only reports: it never opens a
 * popup nor asks for a token (that takes a click, see accountService.renew).
 * When the token runs out it moves the account to `needs-auth` right away,
 * even offline, instead of waiting for the next sync to fail.
 */
export function createSessionMonitor({ auth, account, now = Date.now, leadMs = RENEWAL_LEAD_MS }: Options) {
  let phase: SessionPhase = 'none'
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | null = null
  const listeners = new Set<() => void>()

  function setPhase(next: SessionPhase) {
    if (next === phase) return
    phase = next
    listeners.forEach((l) => l())
  }

  function check() {
    clearTimeout(timer)
    if (!unsubscribe) return
    const session = auth?.session() ?? null
    const time = now()
    if (!session || time >= session.usableUntil) {
      setPhase('none')
      const state = account.getState()
      if (session && 'account' in state && state.account) account.markNeedsAuth(state.account.accountId, 'expired', 'expiry-check')
      return // a new token wakes the monitor up again
    }
    // Google may issue short-lived tokens: never warn during their first half.
    const warnAt = session.usableUntil - Math.min(leadMs, (session.usableUntil - session.obtainedAt) / 2)
    setPhase(time >= warnAt ? 'expiring' : 'active')
    const next = time >= warnAt ? session.usableUntil : warnAt
    timer = setTimeout(check, Math.min(next - time, MAX_WAIT_MS))
  }

  return {
    getPhase: () => phase,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    check,
    start() {
      if (unsubscribe || !auth) return
      unsubscribe = auth.subscribe(check)
      check()
    },
    stop() {
      unsubscribe?.()
      unsubscribe = null
      clearTimeout(timer)
    },
  }
}

export type SessionMonitor = ReturnType<typeof createSessionMonitor>
