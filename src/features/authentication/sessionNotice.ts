import type { AccountState } from '@/services/google/accountService'
import type { SessionPhase } from '@/services/google/sessionMonitor'

/**
 * - `expiring`: still syncing; renewing now avoids a pause.
 * - `paused`: the token was lost during use and sync stopped.
 */
export type SessionNotice = 'expiring' | 'paused'

/** Which notice the Google session calls for, if any. */
export function sessionNoticeFor(account: AccountState, phase: SessionPhase): SessionNotice | null {
  // Opening the app always starts without a token: the indicator says so, without a notice.
  if (account.status === 'needs-auth') return account.reason && account.reason !== 'no-token' ? 'paused' : null
  return account.status === 'connected' && phase === 'expiring' ? 'expiring' : null
}
