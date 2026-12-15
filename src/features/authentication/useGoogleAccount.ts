import { useSyncExternalStore } from 'react'
import { accountService, sessionMonitor } from '@/services/google'
import type { AccountState } from '@/services/google/accountService'
import type { SessionPhase } from '@/services/google/sessionMonitor'

/** Current Google connection state, plus the actions the UI may trigger. */
export function useGoogleAccount(): { state: AccountState; actions: typeof accountService } {
  const state = useSyncExternalStore(accountService.subscribe, accountService.getState)
  return { state, actions: accountService }
}

/** Whether the Google token is about to run out. */
export function useSessionPhase(): SessionPhase {
  return useSyncExternalStore(sessionMonitor.subscribe, sessionMonitor.getPhase)
}
