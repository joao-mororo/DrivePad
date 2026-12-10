import { useSyncExternalStore } from 'react'
import { accountService } from '@/services/google'
import type { AccountState } from '@/services/google/accountService'

/** Current Google connection state, plus the actions the UI may trigger. */
export function useGoogleAccount(): { state: AccountState; actions: typeof accountService } {
  const state = useSyncExternalStore(accountService.subscribe, accountService.getState)
  return { state, actions: accountService }
}
