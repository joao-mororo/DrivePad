import type { AccountService } from './accountService'
import type { GoogleAuth, TokenSession } from './googleAuth'

/** How long before sync would stop the user is told to renew. */
export const RENEWAL_LEAD_MS = 5 * 60_000
/** Longest wait between checks, so waking from sleep is noticed even without a browser event. */
const MAX_WAIT_MS = 30_000

/** When a token should be renewed (or the user warned): `leadMs` before it stops being used, never in its first half. */
export function renewalDueAt(session: TokenSession, leadMs = RENEWAL_LEAD_MS): number {
  return session.usableUntil - Math.min(leadMs, (session.usableUntil - session.obtainedAt) / 2)
}

/**
 * - `none`: no usable token (disconnected, or waiting for authorization).
 * - `active`: the token is good for a while.
 * - `expiring`: the token runs out soon; renewing now avoids any pause.
 */
export type SessionPhase = 'none' | 'active' | 'expiring'

interface Options {
  auth: (Pick<GoogleAuth, 'session' | 'subscribe'> & Partial<Pick<GoogleAuth, 'capabilities'>>) | null
  account: Pick<AccountService, 'getState' | 'markNeedsAuth'>
  now?: () => number
  leadMs?: number
  /**
   * Server sign-in: called while the token is due (or missing) and the account
   * is connected. The resume scheduler decides whether and when to try (backoff,
   * other tabs, offline, hidden tab); calling it often is cheap.
   */
  onRenewalDue?: () => void
}

/**
 * Watches the lifetime of the Google token. It only reports: it never opens a
 * popup nor asks for a token (that takes a click, see accountService.renew).
 * When the token runs out it moves the account to `needs-auth` right away,
 * even offline, instead of waiting for the next sync to fail.
 */
export function createSessionMonitor({ auth, account, now = Date.now, leadMs = RENEWAL_LEAD_MS, onRenewalDue }: Options) {
  /**
   * Server sign-in: the token is renewed in the background before it runs out
   * (no warning, no window), through `onRenewalDue`. Only a lost authorization
   * moves the account to `needs-auth`; sync treats a temporary failure as "offline".
   */
  const silent = auth?.capabilities?.silentRenewal === true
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
    if (silent) {
      const warnAt = session ? renewalDueAt(session, leadMs) : 0
      setPhase(session && time < session.usableUntil ? 'active' : 'none')
      // Only a local check: no request is made here.
      if ((!session || time >= warnAt) && account.getState().status === 'connected') onRenewalDue?.()
      const next = session && time < warnAt ? warnAt : time + MAX_WAIT_MS
      timer = setTimeout(check, Math.min(Math.max(next - time, 1_000), MAX_WAIT_MS))
      return
    }
    if (!session || time >= session.usableUntil) {
      setPhase('none')
      const state = account.getState()
      if (session && 'account' in state && state.account) account.markNeedsAuth(state.account.accountId, 'expired', 'expiry-check')
      return // a new token wakes the monitor up again
    }
    // Google may issue short-lived tokens: never warn during their first half.
    const warnAt = renewalDueAt(session, leadMs)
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
