import type { JWTVerifyGetKey } from 'jose'
import { readConfig, REQUESTED_SCOPES, type AuthConfig } from './config.js'
import { createGoogleClient, GOOGLE_AUTH_URL, type Fetch, type GoogleClient } from './google.js'
import { guardPost } from './guard.js'
import { appRedirect, deleteCookie, json, notFound, parseCookies, redirect, RETRY_AFTER_S, unavailable } from './http.js'
import { createIdTokenVerifier, type IdTokenVerifier } from './idToken.js'
import { attemptCookie, challengeFor, clearAttempt, consumeAttempt, newAttempt, OAUTH_COOKIE } from './oauthState.js'
import { grantedAfterRefresh, grantedAtSignIn, hasDriveFile } from './scopes.js'
import {
  cookieName,
  isSid,
  MAX_SESSIONS,
  readSessions,
  removeSession,
  SESSION_PATH,
  SESSION_REWRITE_AFTER_S,
  sidFor,
  writeSession,
  type SessionData,
  type StoredSession,
} from './session.js'

export interface HandlerDeps {
  env: Record<string, string | undefined>
  fetch?: Fetch
  now?: () => number
  /** Google's public keys (tests pass local ones). */
  jwks?: JWTVerifyGetKey
}

interface Context {
  config: AuthConfig
  google: GoogleClient
  idTokens: IdTokenVerifier
  nowS: number
}

type Resolved = { ok: true; ctx: Context } | { ok: false; response: Response }

/** `unavailable`: answer for a deployment whose configuration is broken (never ends a session). */
function resolve(deps: HandlerDeps, unavailable: () => Response): Resolved {
  const result = readConfig(deps.env)
  if (result.status === 'disabled') return { ok: false, response: notFound() }
  if (result.status === 'invalid') {
    // Names of the missing/invalid variables only, never their values.
    console.error('DrivePad server auth misconfigured:', result.problems.join('; '))
    return { ok: false, response: unavailable() }
  }
  const { config } = result
  return {
    ok: true,
    ctx: {
      config,
      google: createGoogleClient(config.clientId, config.clientSecret, deps.fetch),
      idTokens: createIdTokenVerifier(config.clientId, deps.jwks),
      nowS: Math.floor((deps.now ?? Date.now)() / 1000),
    },
  }
}

const ACCOUNT = /^[A-Za-z0-9_-]{1,128}$/
const isAccount = (value: unknown): value is string => typeof value === 'string' && ACCOUNT.test(value)
const isEmail = (value: unknown): value is string => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value)

/** Sessions that take a slot: readable ones, and ones whose key is missing right now (they may be valid). */
const takesSlot = (s: StoredSession) => s.status === 'ok' || s.status === 'unavailable'

// ---------- GET /api/auth/start ----------

/**
 * Starts an authorization. Always goes to Google: whether a session can be
 * reused is only decided in the callback, once Google has said who the user is.
 * Query: `select=1` (choose an account), `hint=<email>`, `account=<permissionId>`
 * (reconnecting a known account: only used to not count it against the limit),
 * `consent=1` (second round, set by the callback).
 */
export async function handleStart(request: Request, deps: HandlerDeps): Promise<Response> {
  const resolved = resolve(deps, () => appRedirect('error', { code: 'unavailable' }, []))
  if (!resolved.ok) return resolved.response
  const { config, nowS } = resolved.ctx
  if (request.method !== 'GET') return json(405, { error: 'method' })

  const url = new URL(request.url)
  const consent = url.searchParams.get('consent') === '1'
  const select = url.searchParams.get('select') === '1'
  const hint = url.searchParams.get('hint')
  const account = url.searchParams.get('account')

  const sessions = readSessions(config, parseCookies(request.headers.get('Cookie')), nowS)
  const reconnecting = isAccount(account) && sessions.some((s) => s.status === 'ok' && s.data.pid === account)
  if (!reconnecting && sessions.filter(takesSlot).length >= MAX_SESSIONS) {
    return appRedirect('error', { code: 'session_limit' }, [])
  }

  const attempt = newAttempt(consent ? 2 : 1, nowS)
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: REQUESTED_SCOPES.join(' '),
    access_type: 'offline',
    include_granted_scopes: 'true',
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: challengeFor(attempt.verifier),
    code_challenge_method: 'S256',
  })
  // Consent only when a first round brought no refresh token (see handleCallback).
  if (consent) params.set('prompt', 'consent')
  else if (select) params.set('prompt', 'select_account')
  if (isEmail(hint) && !select) params.set('login_hint', hint)
  return redirect(`${GOOGLE_AUTH_URL}?${params}`, [attemptCookie(config, attempt)], 302)
}

// ---------- GET /api/auth/callback ----------

export async function handleCallback(request: Request, deps: HandlerDeps): Promise<Response> {
  const resolved = resolve(deps, () => appRedirect('error', { code: 'unavailable' }, [clearAttempt()]))
  if (!resolved.ok) return resolved.response
  const { config, google, idTokens, nowS } = resolved.ctx
  const clear = clearAttempt()
  const fail = (code: string, more: string[] = []) => appRedirect('error', { code }, [clear, ...more])

  const url = new URL(request.url)
  const cookies = parseCookies(request.headers.get('Cookie'))
  const attempt = consumeAttempt(config, cookies.get(OAUTH_COOKIE), url.searchParams.get('state'), nowS)
  const googleError = url.searchParams.get('error')
  if (googleError) {
    // Only reported for our own attempt; an unknown state is a state error either way.
    if (!attempt) return fail('state')
    return googleError === 'access_denied' ? appRedirect('cancelled', {}, [clear]) : fail('denied')
  }
  const code = url.searchParams.get('code')
  if (!attempt || !code) return fail('state')

  const exchanged = await google.exchangeCode({ code, verifier: attempt.verifier, redirectUri: config.redirectUri })
  if (exchanged.status === 'unavailable') return fail('unavailable')
  if (exchanged.status !== 'ok') return fail('exchange')
  const { tokens } = exchanged

  if (!tokens.idToken) return fail('identity')
  const identity = await idTokens.verify(tokens.idToken, attempt.nonce)
  if (identity.status === 'unavailable') return fail('unavailable')
  if (identity.status !== 'ok') return fail('identity')
  const { sub } = identity.token

  const scopes = grantedAtSignIn(tokens.scope, REQUESTED_SCOPES)
  if (!hasDriveFile(scopes)) return fail('scope')

  const user = await google.about(tokens.accessToken)
  if (user.status === 'scope') return fail('scope')
  if (user.status !== 'ok') return fail('unavailable')
  if (identity.token.email && identity.token.email.toLowerCase() !== user.email.toLowerCase()) return fail('identity')

  if (!tokens.refreshToken) {
    // Google issues a refresh token only on the first offline grant of this
    // client (or with prompt=consent). The tokens of this round are simply
    // dropped: revoking them would end the authorization on every device.
    if (attempt.round === 2) return fail('no_refresh')
    const again = new URLSearchParams({ consent: '1', hint: user.email, account: user.permissionId })
    return redirect(`/api/auth/start?${again}`, [clear], 303)
  }

  const sid = sidFor(config, sub)
  const sessions = readSessions(config, cookies, nowS)
  const sameAccount = sessions.filter((s): s is Extract<StoredSession, { status: 'ok' }> => s.status === 'ok' && s.data.sub === sub)
  // The same Google identity must always be the same Drive user.
  if (sameAccount.some((s) => s.data.pid !== user.permissionId)) {
    console.error('DrivePad sign-in refused: identity_conflict')
    return fail('identity_conflict')
  }
  const others = sessions.filter((s) => s.sid !== sid && takesSlot(s) && !(s.status === 'ok' && s.data.sub === sub))
  if (others.length >= MAX_SESSIONS) return fail('session_limit')

  const previous = sameAccount.find((s) => s.sid === sid)
  const data: SessionData = {
    v: 1,
    rt: tokens.refreshToken,
    sub,
    pid: user.permissionId,
    email: user.email,
    scopes,
    createdAt: previous?.data.createdAt ?? nowS,
    writtenAt: nowS,
  }
  const written = [
    clear,
    writeSession(config, sid, data),
    // The same account under an older name (the SID key changed): one cookie per account.
    ...sameAccount.filter((s) => s.sid !== sid).map((s) => removeSession(s.sid)),
    // Cookies that can never be read again (altered, retired key, expired). Never ones whose key is only missing.
    ...sessions.filter((s) => s.sid !== sid && (s.status === 'invalid' || s.status === 'retired' || s.status === 'expired')).map((s) => removeSessionByName(s.sid)),
  ]
  return appRedirect('connected', { sid }, written)
}

/** Deletes a session cookie even if its name is not a valid sid. */
const removeSessionByName = (sid: string) => (isSid(sid) ? removeSession(sid) : deleteCookie(cookieName(sid), SESSION_PATH))

// ---------- POST /api/auth/token ----------

const sessionError = { invalid: 'session_invalid', retired: 'session_retired', expired: 'session_expired' } as const

/**
 * Renews the access token of one session. Never deletes a cookie: a response
 * that arrives late must not remove a newer session (the page calls /logout
 * for that, under its lock). Writes the cookie only when it must: Google sent
 * a different refresh token, the cookie uses an old key, or it is old.
 */
export async function handleToken(request: Request, deps: HandlerDeps): Promise<Response> {
  const resolved = resolve(deps, () => unavailable({ error: 'auth_unavailable' }, RETRY_AFTER_S.configuration))
  if (!resolved.ok) return resolved.response
  const { config, google, idTokens, nowS } = resolved.ctx
  const guard = await guardPost(request, config.allowedOrigins)
  if (!guard.ok) return guard.response
  const { sid, account } = guard.body
  if ((sid !== undefined && !isSid(sid)) || (account !== undefined && !isAccount(account)) || (sid === undefined && account === undefined)) {
    return json(400, { error: 'body' })
  }

  const sessions = readSessions(config, parseCookies(request.headers.get('Cookie')), nowS)
  let session: StoredSession | undefined
  if (sid !== undefined) {
    session = sessions.find((s) => s.sid === sid)
  } else {
    session = sessions.find((s) => s.status === 'ok' && s.data.pid === account)
    // The account may be in a cookie this deployment cannot read right now.
    if (!session && sessions.some((s) => s.status === 'unavailable')) return unavailable({ error: 'auth_unavailable' }, RETRY_AFTER_S.configuration)
  }
  if (!session) return json(401, { error: 'no_session' })
  if (session.status === 'unavailable') return unavailable({ error: 'auth_unavailable', sid: session.sid }, RETRY_AFTER_S.configuration)
  if (session.status !== 'ok') return json(401, { error: sessionError[session.status], sid: session.sid })
  if (account !== undefined && session.data.pid !== account) return json(409, { error: 'account_mismatch' })
  const { data } = session

  const refreshed = await google.refresh(data.rt)
  if (refreshed.status === 'invalid_grant') return json(401, { error: 'reauth', sid: session.sid })
  if (refreshed.status === 'rejected') {
    console.error('DrivePad token refresh rejected by Google:', refreshed.error)
    return unavailable({ error: 'auth_unavailable' }, RETRY_AFTER_S.configuration)
  }
  if (refreshed.status === 'unavailable') return unavailable({ error: 'upstream_unavailable' }, RETRY_AFTER_S.upstream)
  const { tokens } = refreshed

  const scopes = grantedAfterRefresh(tokens.scope, data.scopes)
  if (!hasDriveFile(scopes)) return json(401, { error: 'scope', sid: session.sid })

  // Identity: the Drive user must still be the one this session belongs to.
  // A refreshed ID token, when present, must also name the same `sub`; when
  // absent, the Drive check alone decides (never a failure by itself).
  let proof: 'drive' | 'drive+id_token' = 'drive'
  if (tokens.idToken) {
    const verified = await idTokens.verify(tokens.idToken, null)
    if (verified.status === 'unavailable') return unavailable({ error: 'upstream_unavailable' }, RETRY_AFTER_S.upstream)
    if (verified.status !== 'ok' || verified.token.sub !== data.sub) return json(401, { error: 'identity', sid: session.sid })
    proof = 'drive+id_token'
  }
  const user = await google.about(tokens.accessToken)
  if (user.status === 'scope') return json(401, { error: 'scope', sid: session.sid })
  if (user.status !== 'ok') return unavailable({ error: 'upstream_unavailable' }, RETRY_AFTER_S.upstream)
  if (user.permissionId !== data.pid) return json(401, { error: 'identity', sid: session.sid })

  const rotated = tokens.refreshToken !== null && tokens.refreshToken !== data.rt
  const cookies =
    rotated || !session.primaryKey || nowS - data.writtenAt > SESSION_REWRITE_AFTER_S
      ? [writeSession(config, session.sid, { ...data, rt: tokens.refreshToken ?? data.rt, scopes, email: user.email, writtenAt: nowS })]
      : []
  return json(
    200,
    { accessToken: tokens.accessToken, expiresIn: tokens.expiresIn, permissionId: data.pid, email: user.email, sid: session.sid, identity: proof },
    cookies,
  )
}

// ---------- POST /api/auth/logout ----------

/** Ends the session of THIS browser only. Never contacts Google: other devices keep working. */
export async function handleLogout(request: Request, deps: HandlerDeps): Promise<Response> {
  const resolved = resolve(deps, () => json(503, { error: 'auth_unavailable' }))
  if (!resolved.ok) return resolved.response
  const guard = await guardPost(request, resolved.ctx.config.allowedOrigins)
  if (!guard.ok) return guard.response
  const { sid } = guard.body
  if (typeof sid !== 'string' || sid.length > 64 || !/^[A-Za-z0-9_-]+$/.test(sid)) return json(400, { error: 'body' })
  return json(200, { result: 'logged_out' }, [removeSessionByName(sid)])
}

// ---------- POST /api/auth/revoke ----------

/**
 * Removes DrivePad's authorization from the Google account (every device).
 * The cookie is deleted ONLY when Google accepted the revocation.
 */
export async function handleRevoke(request: Request, deps: HandlerDeps): Promise<Response> {
  const resolved = resolve(deps, () => json(503, { result: 'failed', error: 'auth_unavailable' }))
  if (!resolved.ok) return resolved.response
  const { config, google, nowS } = resolved.ctx
  const guard = await guardPost(request, config.allowedOrigins)
  if (!guard.ok) return guard.response
  const { sid, confirm } = guard.body
  if (confirm !== true) return json(400, { error: 'confirm_required' })
  if (!isSid(sid)) return json(400, { error: 'body' })

  const session = readSessions(config, parseCookies(request.headers.get('Cookie')), nowS).find((s) => s.sid === sid)
  if (!session) return json(401, { error: 'no_session' })
  if (session.status === 'unavailable') return json(503, { result: 'pending', error: 'auth_unavailable' })
  if (session.status !== 'ok') return json(401, { error: sessionError[session.status], sid })

  const revoked = await google.revoke(session.data.rt)
  switch (revoked.status) {
    case 'revoked':
      return json(200, { result: 'revoked' }, [removeSession(sid)])
    case 'invalid_token':
      // Already invalid: revoked elsewhere, or expired with the grant still in place. Not a confirmed revocation.
      return json(409, { result: 'unconfirmed' })
    case 'failed':
      return json(502, { result: 'failed', error: revoked.error.slice(0, 64) })
    default:
      return json(503, { result: 'pending' })
  }
}

// ---------- POST /api/auth/sessions ----------

/** Sessions of this browser, for the user to see and free slots. Never includes tokens. */
export async function handleSessions(request: Request, deps: HandlerDeps): Promise<Response> {
  const resolved = resolve(deps, () => json(503, { error: 'auth_unavailable' }))
  if (!resolved.ok) return resolved.response
  const { config, nowS } = resolved.ctx
  const guard = await guardPost(request, config.allowedOrigins)
  if (!guard.ok) return guard.response
  const sessions = readSessions(config, parseCookies(request.headers.get('Cookie')), nowS).map((s) =>
    s.status === 'ok'
      ? { sid: s.sid, status: s.status, email: s.data.email, permissionId: s.data.pid, createdAt: s.data.createdAt * 1000 }
      : { sid: s.sid, status: s.status },
  )
  return json(200, { sessions, max: MAX_SESSIONS })
}
