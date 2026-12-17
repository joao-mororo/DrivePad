import type { AccountState } from './accountService'
import type { GoogleAuth } from './googleAuth'

interface Options {
  auth: Pick<GoogleAuth, 'preload'> | null
  account: { getState(): AccountState; subscribe(listener: () => void): () => unknown }
  isOnline?: () => boolean
}

/**
 * Loads Google's sign-in script before it is needed, so that "Renovar" opens
 * the window at once. Only when there is an account to authorize and the
 * device is online: without an account nothing is downloaded (connecting a new
 * account loads it on the click, as before). It only loads a script: it never
 * opens a window, asks for a token or changes the account's state. A failure
 * is retried when the account changes or the connection comes back.
 */
export function createGisPreloader({ auth, account, isOnline = () => navigator.onLine }: Options) {
  let loaded = false
  let loading = false
  let unsubscribe: (() => void) | null = null

  function attempt() {
    if (!auth || loaded || loading || !isOnline()) return
    const state = account.getState()
    if (!('account' in state) || !state.account) return
    loading = true
    void auth.preload().then((ok) => {
      loaded = ok
      loading = false
    })
  }

  return {
    attempt,
    start() {
      if (unsubscribe) return
      unsubscribe = account.subscribe(attempt)
      attempt()
    },
    stop() {
      unsubscribe?.()
      unsubscribe = null
    },
  }
}
