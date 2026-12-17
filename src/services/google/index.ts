import { accountsRepository } from '@/services/storage/accountsRepository'
import { createAccountService, createBroadcastAccountChannel } from './accountService'
import { createBrowserAuthDiagnostics } from './authDiagnostics'
import { createGisPreloader } from './gisPreload'
import { authLossOf, AuthRequiredError } from './driveErrors'
import { createDriveClient } from './driveClient'
import { registerFolderProbe } from './folderProbe'
import { createGoogleAuth, getGoogleClientId, type GoogleAuth } from './googleAuth'
import { createServerAuth, type LockManagerLike } from './serverAuth'
import { createBroadcastResumeChannel, createResumeScheduler, type ResumeKind } from './resumeScheduler'
import { createSessionMonitor, renewalDueAt } from './sessionMonitor'

const clientId = getGoogleClientId()

/** Temporary: records why the Google token is lost (see authDiagnostics.ts). */
export const authDiagnostics = createBrowserAuthDiagnostics()

/**
 * Sign-in strategy. `server` (VITE_DRIVEPAD_AUTH_MODE=server, validation builds
 * only) needs Web Locks: without them it is never used, and the GIS flow is.
 */
const serverRequested = import.meta.env.VITE_DRIVEPAD_AUTH_MODE === 'server'
const locks: LockManagerLike | null = typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null
const serverAuth = serverRequested && locks ? createServerAuth({ locks }) : null

/** Why the server sign-in was requested but is not in use, for the UI. */
export const serverAuthUnavailable: 'no-web-locks' | null = serverRequested && !locks ? 'no-web-locks' : null

export const googleAuth: GoogleAuth | null = serverAuth ?? (clientId ? createGoogleAuth(clientId, { diagnostics: authDiagnostics }) : null)

/**
 * While the server sign-in is validated, a DrivePad folder is never created:
 * if the existing one cannot be seen, that is an error to investigate, not a
 * reason for a second folder. VITE_DRIVEPAD_ALLOW_FOLDER_CREATE=true lifts it.
 */
export const allowFolderCreation = !serverAuth || import.meta.env.VITE_DRIVEPAD_ALLOW_FOLDER_CREATE === 'true'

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
  allowFolderCreation,
})

/**
 * Server sign-in: automatic, windowless attempts (startup, token due, after a
 * temporary failure), paced and coordinated between tabs. See resumeScheduler.ts.
 */
const resumeScheduler = serverAuth && locks
  ? createResumeScheduler({
      locks: navigator.locks,
      storage: (() => {
        try {
          return window.localStorage
        } catch {
          return null
        }
      })(),
      channel: createBroadcastResumeChannel(),
      accountId: () => {
        const state = accountService.getState()
        return 'account' in state && state.account ? state.account.accountId : null
      },
      needed: (): ResumeKind | null => {
        const state = accountService.getState()
        // A lost authorization (rejected, scope…) needs the user: never retried automatically.
        if (state.status === 'needs-auth') return (state.reason ?? 'no-token') === 'no-token' ? 'resume' : null
        if (state.status !== 'connected') return null
        const session = serverAuth.session()
        return !session || Date.now() >= renewalDueAt(session) ? 'renew' : null
      },
      async attempt(kind) {
        if (kind === 'resume') {
          const result = await accountService.resumeSilently()
          if (!result.ok && result.error !== undefined) throw result.error
          return
        }
        const state = accountService.getState()
        try {
          await serverAuth.renewSilently!()
        } catch (error) {
          const lost = authLossOf(error)
          if (lost && 'account' in state && state.account) accountService.markNeedsAuth(state.account.accountId, lost, 'expiry-check')
          throw error
        }
      },
      isOnline: () => navigator.onLine !== false,
      isVisible: () => document.visibilityState === 'visible',
    })
  : null

export const sessionMonitor = createSessionMonitor({
  auth: googleAuth,
  account: accountService,
  onRenewalDue: resumeScheduler ? () => resumeScheduler.poke('due') : undefined,
})

const gisPreloader = createGisPreloader({ auth: googleAuth, account: accountService })

if (serverAuth) registerFolderProbe({ drive: driveClient, accounts: accountsRepository })

/** Keeps the resume schedule in step with the account: removed on disconnect and account change. */
function followAccount(scheduler: NonNullable<typeof resumeScheduler>): () => void {
  let previous = accountService.getState()
  return accountService.subscribe(() => {
    const state = accountService.getState()
    const previousId = 'account' in previous && previous.account ? previous.account.accountId : null
    const id = 'account' in state && state.account ? state.account.accountId : null
    if (state.status === 'disconnected' || state.status === 'unconfigured' || (previousId && id && previousId !== id)) {
      void scheduler.clear()
    } else if (state.status === 'connected' && previous.status !== 'connected') {
      // Connected again by any path (a click, the return from Google, an automatic attempt).
      void scheduler.succeeded()
    }
    previous = state
    scheduler.poke('state')
  })
}

/**
 * Starts watching the token's lifetime, and has Google's sign-in script ready
 * for the next click. Returns a function that stops both.
 * `after`: automatic sign-in attempts wait for it (startup and the return from
 * Google must finish first, so they never race).
 */
export function startSessionMonitor({ after }: { after?: Promise<unknown> } = {}): () => void {
  sessionMonitor.start()
  gisPreloader.start()
  let stopped = false
  let unfollow: (() => void) | null = null
  if (resumeScheduler) {
    void Promise.resolve(after)
      .catch(() => undefined)
      .then(() => {
        if (stopped) return
        unfollow = followAccount(resumeScheduler)
        resumeScheduler.start()
      })
  }
  const online = () => {
    gisPreloader.attempt()
    resumeScheduler?.poke('online')
  }
  window.addEventListener('online', online)
  // Timers are throttled in background tabs and stop while the computer sleeps.
  const check = (event: Event) => {
    sessionMonitor.check()
    if (document.visibilityState === 'visible') resumeScheduler?.poke(event.type === 'focus' ? 'focus' : 'visible')
  }
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)
  return () => {
    stopped = true
    unfollow?.()
    resumeScheduler?.stop()
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('focus', check)
    window.removeEventListener('online', online)
    gisPreloader.stop()
    sessionMonitor.stop()
  }
}
