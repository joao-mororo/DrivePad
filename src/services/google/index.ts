import { accountsRepository } from '@/services/storage/accountsRepository'
import { createAccountService, createBroadcastAccountChannel } from './accountService'
import { createBrowserAuthDiagnostics } from './authDiagnostics'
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

/** Starts watching the token's lifetime. Returns a function that stops it. */
export function startSessionMonitor(): () => void {
  sessionMonitor.start()
  // Timers are throttled in background tabs and stop while the computer sleeps.
  const check = () => sessionMonitor.check()
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)
  return () => {
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('focus', check)
    sessionMonitor.stop()
  }
}
