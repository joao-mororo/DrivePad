import { accountsRepository } from '@/services/storage/accountsRepository'
import { createAccountService, createBroadcastAccountChannel } from './accountService'
import { createBrowserAuthDiagnostics } from './authDiagnostics'
import { createGisPreloader } from './gisPreload'
import { AuthRequiredError } from './driveErrors'
import { createDriveClient } from './driveClient'
import { createGoogleAuth, getGoogleClientId } from './googleAuth'
import { createSessionMonitor } from './sessionMonitor'

const clientId = getGoogleClientId()

/** Temporary: records why the Google token is lost (see authDiagnostics.ts). */
export const authDiagnostics = createBrowserAuthDiagnostics()

export const googleAuth = clientId ? createGoogleAuth(clientId, { diagnostics: authDiagnostics }) : null

export const driveClient = createDriveClient({
  getAccessToken: () => (googleAuth ? googleAuth.getAccessToken() : Promise.reject(new AuthRequiredError())),
  onTokenRejected: (token, kind, info) =>
    googleAuth ? googleAuth.reportRejected(token, kind, info) : { stale: false, cause: kind === 'scope' ? 'scope' : 'rejected' },
})

export const accountService = createAccountService({
  auth: googleAuth,
  drive: driveClient,
  identify: (accessToken) =>
    createDriveClient({
      getAccessToken: async () => accessToken,
      // A hung request must not leave the renewal open forever.
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15_000) }),
    }).getUser(),
  accounts: accountsRepository,
  diagnostics: authDiagnostics,
  channel: createBroadcastAccountChannel(),
})

export const sessionMonitor = createSessionMonitor({ auth: googleAuth, account: accountService })

const gisPreloader = createGisPreloader({ auth: googleAuth, account: accountService })

/**
 * Starts watching the token's lifetime, and has Google's sign-in script ready
 * for the next click. Returns a function that stops both.
 */
export function startSessionMonitor(): () => void {
  sessionMonitor.start()
  gisPreloader.start()
  const retryPreload = () => gisPreloader.attempt()
  window.addEventListener('online', retryPreload)
  // Timers are throttled in background tabs and stop while the computer sleeps.
  const check = () => sessionMonitor.check()
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)
  return () => {
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('focus', check)
    window.removeEventListener('online', retryPreload)
    gisPreloader.stop()
    sessionMonitor.stop()
  }
}
