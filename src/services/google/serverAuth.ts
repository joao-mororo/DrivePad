import { AuthRequiredError, DriveApiError, type AuthLossReason } from './driveErrors'
import { AuthCancelledError, type AuthCapabilities, type AuthorizeOptions, type GoogleAuth, type RejectionOutcome, type TokenSession } from './googleAuth'
import { runBeforeAuthNavigation } from './navigationGuard'

/**
 * Sign-in through the app's own server (/api/auth, Vercel Functions): the
 * server keeps the refresh token in an encrypted HttpOnly cookie and hands
 * this page short-lived access tokens. Drive is still called directly.
 *
 * Concurrency. Every call that may change the session cookie (token, logout,
 * revoke) runs under ONE Web Lock shared by the tabs of this browser. This is
 * a browser-side protection, not a distributed lock: it cannot see other
 * browsers, and a page that is closed releases it. The server is therefore
 * written so that overlapping calls can never mix accounts or lose data (at
 * worst, a rotated refresh token is lost and the user reconnects).
 *
 * Timeouts. Aborting a fetch does not stop the function. So when no answer
 * arrives, the lock is kept until the function has certainly ended
 * (FUNCTION_MAX_DURATION_MS after the request was sent, plus a margin) before
 * another call may start. Without Web Locks, nothing is sent at all.
 */

/** Must match `maxDuration` in vercel.json (checked by server/auth/contract.test.ts). */
export const FUNCTION_MAX_DURATION_MS = 15_000
export const SERVER_AUTH_TIMINGS = {
  /** No answer by then: the request is abandoned (the function may still be running). */
  requestTimeoutMs: 20_000,
  /** After an unanswered request, the lock is held until this long after it was sent. */
  holdAfterUnknownMs: FUNCTION_MAX_DURATION_MS + 10_000,
  /** Longest wait for the lock; more than the hold, so a waiting tab normally gets it. */
  lockWaitMs: 35_000,
}
export const SERVER_AUTH_LOCK = 'drivepad:server-auth'

export const SERVER_CAPABILITIES: AuthCapabilities = { mode: 'server', silentRenewal: true, localDisconnect: true, globalRevoke: true }

export type RevokeOutcome =
  /** Google accepted: the authorization is gone on every device. */
  | 'revoked'
  /** Not done (no answer, Google or server unavailable): nothing changed; try again. */
  | 'pending'
  /** Google no longer knows this token: revoked elsewhere or expired. Not a confirmed revocation. */
  | 'unconfirmed'
  /** Refused: nothing changed; the user can remove access in their Google account. */
  | 'failed'

export interface BrowserSession {
  sid: string
  status: 'ok' | 'invalid' | 'retired' | 'expired' | 'unavailable'
  email?: string
  permissionId?: string
  createdAt?: number
}

export interface ServerAuth extends GoogleAuth {
  /** Binds this page to a session (after the callback: by sid; on startup: by account) and gets a token. */
  resume(selector: { sid: string } | { account: string }): Promise<{ permissionId: string; email: string }>
  /** Ends this device's session (the Google authorization stays). */
  logoutDevice(accountId: string): Promise<void>
  /** Removes the authorization at Google for every device. */
  revoke(accountId: string): Promise<RevokeOutcome>
  listSessions(): Promise<{ sessions: BrowserSession[]; max: number }>
  logoutSession(sid: string): Promise<void>
}

/** The parts of the Web Locks API used here. */
export interface LockManagerLike {
  request<T>(name: string, options: { mode: 'exclusive'; signal?: AbortSignal }, callback: () => Promise<T>): Promise<T>
}

export interface ServerAuthOptions {
  locks: LockManagerLike | null
  fetch?: typeof fetch
  now?: () => number
  navigate?: (url: string) => void
  sleep?: (ms: number) => Promise<void>
  timings?: Partial<typeof SERVER_AUTH_TIMINGS>
}

type CallResult =
  | { kind: 'response'; status: number; body: Record<string, unknown> | null; retryAfterMs: number | null }
  | { kind: 'unknown' }

/**
 * Temporary failure of the sign-in service. Sync treats it as retryable (it is
 * a DriveApiError `server`/`network`), never as a lost authorization. `code`
 * and `retryAfterMs` let automatic retries tell "busy here" from "server down".
 */
export class AuthServiceUnavailableError extends DriveApiError {
  readonly code: string
  readonly retryAfterMs: number | null

  constructor(code: string, status = 0, retryAfterMs: number | null = null, kind: 'server' | 'network' = 'server') {
    super(kind, status, kind === 'network' ? 'Sem resposta do servidor de autenticação.' : `Autenticação indisponível no momento (${code}).`)
    this.name = 'AuthServiceUnavailableError'
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

const temporary = (code: string, status = 0, retryAfterMs: number | null = null) => new AuthServiceUnavailableError(code, status, retryAfterMs)
const noAnswer = () => new AuthServiceUnavailableError('no_answer', 0, null, 'network')

/** Retry-After (seconds or HTTP date) in ms; null when absent or unreadable. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : null
}

/** Codes after which the session cookie can never work again: the page removes it. */
const DEAD_SESSION = new Set(['reauth', 'identity', 'session_invalid', 'session_retired', 'session_expired'])

export function createServerAuth(options: ServerAuthOptions): ServerAuth {
  const {
    locks,
    fetch: fetchImpl = (...args) => fetch(...args),
    now = Date.now,
    navigate = (url) => window.location.assign(url),
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options
  const timings = { ...SERVER_AUTH_TIMINGS, ...options.timings }

  let token: { value: string; obtainedAt: number; expiresAt: number } | null = null
  let bound: { permissionId: string; sid: string | null } | null = null
  let lostReason: AuthLossReason = 'no-token'
  let inflight: Promise<void> | null = null
  /** Bumped by forget/sign-out: a renewal started before must not bring a token back. */
  let generation = 0
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((l) => l())
  const MARGIN_MS = 60_000
  const usable = () => token !== null && token.expiresAt - MARGIN_MS > now()

  function drop(reason: AuthLossReason) {
    token = null
    lostReason = reason
    notify()
  }

  /** Runs `fn` holding the browser lock; refuses (temporary error) rather than run without it. */
  async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!locks) throw temporary('locks_unavailable')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timings.lockWaitMs)
    let acquired = false
    try {
      return await locks.request(SERVER_AUTH_LOCK, { mode: 'exclusive', signal: controller.signal }, () => {
        acquired = true
        clearTimeout(timer)
        return fn()
      })
    } catch (error) {
      if (!acquired) throw temporary('auth_busy')
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * One POST to /api/auth. Call only while holding the lock. If no answer
   * arrives, waits until the function has certainly ended before returning,
   * so the lock is never released while it may still change the session.
   */
  async function call(path: string, body: Record<string, unknown>): Promise<CallResult> {
    const sentAt = now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timings.requestTimeoutMs)
    let response: Response
    try {
      response = await fetchImpl(path, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-DrivePad': '1' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch {
      clearTimeout(timer)
      const wait = sentAt + timings.holdAfterUnknownMs - now()
      if (wait > 0) await sleep(wait)
      return { kind: 'unknown' }
    }
    // The function answered: it is done. A body that cannot be read changes nothing.
    let parsed: Record<string, unknown> | null = null
    try {
      const value: unknown = await response.json()
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>
    } catch {
      parsed = null
    } finally {
      clearTimeout(timer)
    }
    return { kind: 'response', status: response.status, body: parsed, retryAfterMs: parseRetryAfter(response.headers.get('Retry-After'), now()) }
  }

  const text = (value: unknown) => (typeof value === 'string' && value ? value : null)

  /** Under the lock: asks for a token, handles every answer. */
  async function renewLocked(selector: { sid: string } | { account: string }): Promise<{ permissionId: string; email: string }> {
    const startedIn = generation
    let result = await call('/api/auth/token', selector)
    // invalid_grant once more (approved plan): a transient refusal must not end the session.
    if (result.kind === 'response' && result.status === 401 && result.body?.error === 'reauth') {
      result = await call('/api/auth/token', selector)
    }
    if (result.kind === 'unknown') throw noAnswer()
    const { status, body } = result
    const code = text(body?.error)

    if (status === 200) {
      const accessToken = text(body?.accessToken)
      const permissionId = text(body?.permissionId)
      const email = text(body?.email) ?? ''
      const expiresIn = Number(body?.expiresIn)
      if (!accessToken || !permissionId) throw temporary('malformed', status)
      // Disconnected meanwhile: the token must not come back.
      if (generation !== startedIn) throw new AuthRequiredError('no-token')
      // The server picked the cookie of the requested account; never accept another one.
      if ('account' in selector && permissionId !== selector.account) throw temporary('account_mismatch', status)
      const obtainedAt = now()
      const lifetime = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600
      token = { value: accessToken, obtainedAt, expiresAt: obtainedAt + lifetime * 1000 }
      bound = { permissionId, sid: text(body?.sid) }
      notify()
      return { permissionId, email }
    }

    if (status === 401) {
      const sid = text(body?.sid)
      // A session that can never work again is removed now, still under the lock.
      if (code && DEAD_SESSION.has(code) && sid) await call('/api/auth/logout', { sid })
      const reason: AuthLossReason = code === 'scope' ? 'scope' : code === 'no_session' ? 'no-token' : code === 'session_expired' ? 'expired' : 'rejected'
      drop(reason)
      throw new AuthRequiredError(reason)
    }
    // 404 (server sign-in off in this deployment), 409, 503, other: temporary.
    throw temporary(code ?? 'http', status, result.retryAfterMs)
  }

  function renewBound(): Promise<void> {
    if (!bound) return Promise.reject(new AuthRequiredError(lostReason))
    const selector = { account: bound.permissionId }
    inflight ??= withLock(() => renewLocked(selector))
      .then(() => undefined)
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  async function sidOf(accountId: string): Promise<string | null> {
    if (bound?.permissionId === accountId && bound.sid) return bound.sid
    const { sessions } = await listSessions()
    return sessions.find((s) => s.status === 'ok' && s.permissionId === accountId)?.sid ?? null
  }

  async function listSessions(): Promise<{ sessions: BrowserSession[]; max: number }> {
    // Read-only: no lock needed.
    let response: Response
    try {
      response = await fetchImpl('/api/auth/sessions', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-DrivePad': '1' },
        body: '{}',
        signal: AbortSignal.timeout(timings.requestTimeoutMs),
      })
    } catch {
      throw noAnswer()
    }
    if (!response.ok) throw temporary('sessions', response.status)
    const body = (await response.json().catch(() => null)) as { sessions?: BrowserSession[]; max?: number } | null
    return { sessions: Array.isArray(body?.sessions) ? body.sessions : [], max: typeof body?.max === 'number' ? body.max : 5 }
  }

  function forget() {
    generation++
    bound = null
    drop('no-token')
  }

  const auth: ServerAuth = {
    capabilities: SERVER_CAPABILITIES,

    async authorize({ loginHint, selectAccount, accountId }: AuthorizeOptions = {}) {
      // Leaving the page: everything typed is stored first.
      if (!(await runBeforeAuthNavigation())) {
        throw new AuthCancelledError('Não foi possível salvar suas alterações antes de ir ao Google. Tente novamente.')
      }
      const params = new URLSearchParams()
      if (selectAccount) params.set('select', '1')
      if (loginHint) params.set('hint', loginHint)
      if (accountId) params.set('account', accountId)
      const query = params.toString()
      navigate(`/api/auth/start${query ? `?${query}` : ''}`)
      // The page is being replaced; the result arrives on the next load (?drivepad_auth=…).
      return new Promise<void>(() => {})
    },

    preload: async () => true,

    async getAccessToken() {
      if (usable()) return token!.value
      if (token) drop('expired')
      await renewBound()
      if (!usable()) throw new AuthRequiredError(lostReason)
      return token!.value
    },

    hasValidToken: usable,

    session: (): TokenSession | null => token && { obtainedAt: token.obtainedAt, usableUntil: token.expiresAt - MARGIN_MS },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    reportRejected(rejected, kind): RejectionOutcome {
      if (token && token.value !== rejected) return { stale: true }
      if (kind === 'scope') {
        drop('scope')
        return { stale: false, cause: 'scope' }
      }
      // Drive refused the token: drop it; the client retries once, with a renewed one.
      if (token) drop('rejected')
      return bound ? { stale: true } : { stale: false, cause: 'rejected' }
    },

    forget,

    /** Never revokes: ending this device is logoutDevice; revoking is an explicit, confirmed action. */
    async signOut() {
      const accountId = bound?.permissionId
      if (accountId) await auth.logoutDevice(accountId)
      else forget()
    },

    renewSilently: renewBound,

    async resume(selector) {
      const result = await withLock(() => renewLocked(selector))
      return result
    },

    async logoutDevice(accountId) {
      const sid = await sidOf(accountId)
      if (sid) await auth.logoutSession(sid)
      forget()
    },

    async logoutSession(sid) {
      await withLock(async () => {
        const result = await call('/api/auth/logout', { sid })
        if (result.kind === 'unknown') throw noAnswer()
        if (result.status !== 200) throw temporary(text(result.body?.error) ?? 'logout', result.status)
      })
      if (bound?.sid === sid) forget()
    },

    async revoke(accountId) {
      let sid: string | null
      try {
        sid = await sidOf(accountId)
      } catch {
        return 'pending'
      }
      if (!sid) return 'failed'
      const outcome = await withLock(async (): Promise<RevokeOutcome> => {
        const result = await call('/api/auth/revoke', { sid, confirm: true })
        if (result.kind === 'unknown') return 'pending'
        if (result.status === 200 && result.body?.result === 'revoked') return 'revoked'
        if (result.status === 409) return 'unconfirmed'
        if (result.status === 503) return 'pending'
        return 'failed'
      }).catch((): RevokeOutcome => 'pending')
      if (outcome === 'revoked') forget()
      return outcome
    },

    listSessions,
  }
  return auth
}
