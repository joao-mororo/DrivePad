import type { AuthDiagnostics } from './authDiagnostics'
import { AuthRequiredError, type AuthLossReason } from './driveErrors'

/** Only access to files created by DrivePad itself (docs/ARCHITECTURE.md, R1). */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const GIS_SRC = 'https://accounts.google.com/gsi/client'
/** A token this close to its expiry is not handed out, so requests never race it. */
export const EXPIRY_MARGIN_MS = 60_000
/**
 * Google may never call back if the user closes the popup (GIS docs), so an
 * authorization that has not finished by then is abandoned and can be retried.
 */
export const AUTHORIZE_TIMEOUT_MS = 3 * 60_000

export function getGoogleClientId(): string | null {
  const id = import.meta.env.VITE_GOOGLE_CLIENT_ID
  return id && id.trim() ? id.trim() : null
}

export class AuthCancelledError extends Error {
  constructor(message = 'A autorização foi cancelada.') {
    super(message)
    this.name = 'AuthCancelledError'
  }
}

type GisOAuth2 = NonNullable<Window['google']>['accounts']['oauth2']

let gisLoading: Promise<void> | null = null

/** Loads the GIS script on demand (never at startup: the app must work offline). */
function loadBrowserGis(): Promise<GisOAuth2> {
  if (window.google?.accounts?.oauth2) return Promise.resolve(window.google.accounts.oauth2)
  gisLoading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = GIS_SRC
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => {
      gisLoading = null
      script.remove()
      reject(new Error('Não foi possível carregar o login do Google. Verifique a conexão.'))
    }
    document.head.appendChild(script)
  })
  return gisLoading.then(() => window.google!.accounts.oauth2)
}

/** What happened when the Drive API refused a token (see `reportRejected`). */
export type RejectionOutcome =
  /** The token that failed is the current one; it is dropped. */
  | { stale: false; cause: AuthLossReason }
  /** A newer token was obtained meanwhile: the request can be retried with it. */
  | { stale: true }

export interface AuthorizeOptions {
  loginHint?: string
  selectAccount?: boolean
  /** The account being re-authorized, if any (server sign-in: it does not count against the session limit). */
  accountId?: string
  /**
   * Checks the new token before it replaces the current one (e.g. that it
   * belongs to the same account). If it rejects, the current token stays in use.
   */
  verify?: (accessToken: string) => Promise<void>
}

/** Timing of the current token (never its value). */
export interface TokenSession {
  obtainedAt: number
  /** From this moment on the token is no longer handed out (expiry minus the margin). */
  usableUntil: number
}

/**
 * What a sign-in strategy can do, so the UI never shows the same button with
 * different effects (docs/ARCHITECTURE.md §7.2).
 */
export interface AuthCapabilities {
  mode: 'gis' | 'server'
  /** Renews tokens without the user (server sign-in only). */
  silentRenewal: boolean
  /** Can end the session of this device only, leaving the Google authorization in place. */
  localDisconnect: boolean
  /** Can remove DrivePad's authorization from the Google account (every device). */
  globalRevoke: boolean
}

export const GIS_CAPABILITIES: AuthCapabilities = { mode: 'gis', silentRenewal: false, localDisconnect: false, globalRevoke: true }

export interface GoogleAuth {
  readonly capabilities: AuthCapabilities
  /**
   * Opens Google's authorization popup. Must be called from a user gesture.
   * A call made while another is still open joins it (no second popup).
   */
  authorize(options?: AuthorizeOptions): Promise<void>
  /**
   * Downloads Google's sign-in script ahead of a click, so that the click opens
   * the window right away (a window opened after waiting for a download may be
   * blocked by the browser). Never opens a window nor asks for a token.
   * Resolves to false if the script could not be loaded; it can be called again.
   */
  preload(): Promise<boolean>
  /** A valid access token, or AuthRequiredError (with the reason): tokens are never renewed without the user. */
  getAccessToken(): Promise<string>
  hasValidToken(): boolean
  session(): TokenSession | null
  /** Notified when a token is obtained or dropped. */
  subscribe(listener: () => void): () => void
  /**
   * The Drive API answered 401 (`auth`) or "insufficient scope" (`scope`) for
   * `token`. Decides why, from the local token state, and drops the token so
   * it is no longer considered valid.
   */
  reportRejected(token: string, kind: 'auth' | 'scope', info: { httpStatus: number; apiReason: string | null }): RejectionOutcome
  /** Drops the token without contacting Google (the grant was revoked elsewhere). */
  forget(): void
  /** Forgets the token and revokes the grant at Google. Files in Drive are untouched. */
  signOut(): Promise<void>
  /**
   * Gets a new token without the user, before the current one runs out
   * (only when `capabilities.silentRenewal`). Rejects like getAccessToken.
   */
  renewSilently?(): Promise<void>
}

export interface GoogleAuthOptions {
  now?: () => number
  diagnostics?: Pick<AuthDiagnostics, 'tokenIssued' | 'tokenCleared' | 'authRejected'>
  loadGis?: () => Promise<GisOAuth2>
  timeoutMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/**
 * GIS token model: short-lived access token kept in memory only. There is no
 * refresh token in a browser-only app and no silent renewal: when it expires
 * (or Google rejects it) the user re-authorizes with a click (usually no
 * consent screen, since `prompt: ''` only asks the first time).
 */
export function createGoogleAuth(clientId: string, options: GoogleAuthOptions = {}): GoogleAuth {
  const {
    now = Date.now,
    diagnostics,
    loadGis = loadBrowserGis,
    timeoutMs = AUTHORIZE_TIMEOUT_MS,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  } = options

  let token: { value: string; obtainedAt: number; expiresInSec: number; expiresAt: number } | null = null
  /** Why the last token was lost: reported by getAccessToken until a new one is obtained. */
  let lostReason: AuthLossReason = 'no-token'
  let pending: Promise<void> | null = null
  /** The sign-in library, once loaded: from then on a click opens the window without any wait. */
  let gis: GisOAuth2 | null = null
  const load = () => loadGis().then((loaded) => (gis = loaded))
  /** Bumped by sign-out: an authorization started before it must not bring a token back. */
  let generation = 0
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((l) => l())

  const usable = () => token !== null && token.expiresAt - EXPIRY_MARGIN_MS > now()

  function drop(reason: AuthLossReason) {
    if (token) diagnostics?.tokenCleared()
    token = null
    lostReason = reason
    notify()
  }

  async function requestToken({ loginHint, selectAccount, verify }: AuthorizeOptions) {
    const startedIn = generation
    // Already loaded (preload): no await, so the window opens within the user's click.
    const oauth2 = gis ?? (await load())
    const issued = await new Promise<NonNullable<typeof token>>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return // a late answer after the timeout is ignored; the user can retry
        settled = true
        clearTimer(timer)
        fn()
      }
      const timer = setTimer(
        () => finish(() => reject(new AuthCancelledError('A autorização não foi concluída. Tente novamente.'))),
        timeoutMs,
      )
      const client = oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: (response) =>
          finish(() => {
            if (response.error || !response.access_token) {
              reject(new AuthCancelledError(response.error_description ?? response.error ?? undefined))
              return
            }
            if (!oauth2.hasGrantedAllScopes(response, DRIVE_SCOPE)) {
              reject(new AuthCancelledError('O acesso ao Google Drive não foi autorizado.'))
              return
            }
            const obtainedAt = now()
            const expiresInSec = Number(response.expires_in)
            const lifetime = Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 3600
            resolve({ value: response.access_token, obtainedAt, expiresInSec: lifetime, expiresAt: obtainedAt + lifetime * 1000 })
          }),
        error_callback: (error) =>
          finish(() =>
            reject(
              new AuthCancelledError(
                error.type === 'popup_failed_to_open'
                  ? 'O navegador bloqueou a janela de login do Google.'
                  : 'A janela de login foi fechada antes de concluir.',
              ),
            ),
          ),
      })
      try {
        client.requestAccessToken({ prompt: selectAccount ? 'select_account' : '', login_hint: loginHint })
      } catch (error) {
        finish(() => reject(error))
      }
    })
    const assertCurrent = () => {
      if (generation !== startedIn) throw new AuthCancelledError('A conta foi desconectada durante a autorização.')
    }
    assertCurrent()
    await verify?.(issued.value)
    assertCurrent()
    token = issued
    notify()
    diagnostics?.tokenIssued({ obtainedAt: issued.obtainedAt, expiresInSec: issued.expiresInSec })
  }

  return {
    capabilities: GIS_CAPABILITIES,

    authorize(request = {}) {
      pending ??= requestToken(request).finally(() => {
        pending = null
      })
      return pending
    },

    preload() {
      if (gis) return Promise.resolve(true)
      return load().then(
        () => true,
        () => false,
      )
    },

    async getAccessToken() {
      if (token && !usable()) drop('expired')
      if (!token) throw new AuthRequiredError(lostReason)
      return token.value
    },

    hasValidToken: usable,

    session: () => token && { obtainedAt: token.obtainedAt, usableUntil: token.expiresAt - EXPIRY_MARGIN_MS },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    reportRejected(rejected, kind, info) {
      let outcome: RejectionOutcome
      if (token && token.value !== rejected) {
        outcome = { stale: true }
      } else if (!token) {
        // Already dropped (another request reported it first).
        outcome = { stale: false, cause: kind === 'scope' ? 'scope' : lostReason === 'no-token' ? 'rejected' : lostReason }
      } else {
        // Expired by our clock (within the margin counts) vs. refused while still valid.
        const cause: AuthLossReason = kind === 'scope' ? 'scope' : usable() ? 'rejected' : 'expired'
        drop(cause)
        outcome = { stale: false, cause }
      }
      if (!outcome.stale) diagnostics?.authRejected({ ...info, cause: outcome.cause })
      return outcome
    },

    forget() {
      generation++
      drop('no-token')
    },

    async signOut() {
      const current = token
      generation++
      drop('no-token')
      const oauth2 = typeof window !== 'undefined' ? window.google?.accounts?.oauth2 : undefined
      if (current && oauth2) {
        await new Promise<void>((resolve) => oauth2.revoke(current.value, resolve))
      }
    },
  }
}
