import { beforeEach, describe, expect, it } from 'vitest'
import { readConfig, type AuthConfig } from './config.js'
import { open } from './crypto.js'
import { handleCallback, handleLogout, handleRevoke, handleSessions, handleStart, handleToken, type HandlerDeps } from './handlers.js'
import { OAUTH_COOKIE, type OAuthAttempt } from './oauthState.js'
import { cookieName, SESSION_PREFIX, sidFor, type SessionData } from './session.js'
import {
  alice,
  bob,
  cookieJar,
  fakeGoogle,
  get,
  jwks,
  KEY_A,
  KEY_B,
  post,
  testEnv,
  type CookieJar,
  type FakeGoogle,
  type GoogleUser,
} from './testSupport.js'

const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file'
type Body = Record<string, unknown>
const read = async (response: Response) => (await response.json()) as Body
let google: FakeGoogle
let jar: CookieJar
let env: Record<string, string | undefined>
let now: number

const deps = (): HandlerDeps => ({ env, fetch: google.fetch, jwks, now: () => now })
const config = (): AuthConfig => {
  const result = readConfig(env)
  if (result.status !== 'ok') throw new Error('test config')
  return result.config
}

beforeEach(() => {
  google = fakeGoogle()
  jar = cookieJar()
  env = testEnv()
  now = Date.now()
})

/** The attempt sealed in the temporary cookie (what Google would echo back). */
function attemptIn(target: CookieJar): OAuthAttempt {
  const opened = open(OAUTH_COOKIE, target.cookies.get(OAUTH_COOKIE)!, config().keys, config().retiredKeyIds)
  if (opened.status !== 'ok') throw new Error('no attempt')
  return opened.payload as OAuthAttempt
}

function sessionIn(target: CookieJar, user: GoogleUser): SessionData | null {
  const name = cookieName(sidFor(config(), user.sub))
  const value = target.cookies.get(name)
  if (!value) return null
  const opened = open(name, value, config().keys, config().retiredKeyIds)
  return opened.status === 'ok' ? (opened.payload as SessionData) : null
}

const params = (response: Response) => new URL(response.headers.get('Location')!, 'https://drivepad.test').searchParams

/** Start → Google approves → callback (following a consent round if the callback asks for one). */
async function signIn(user: GoogleUser, target = jar, options: { refreshToken?: boolean | 'second-round'; scope?: string; query?: string } = {}) {
  let start = target.apply(await handleStart(get(`/api/auth/start${options.query ?? '?select=1'}`, target), deps()))
  for (let round = 1; round <= 2; round++) {
    if (!start.headers.get('Location')!.startsWith('https://accounts.google.com/')) return { start, callback: null }
    const attempt = attemptIn(target)
    const issueRefresh = options.refreshToken === 'second-round' ? round === 2 : options.refreshToken !== false
    const code = google.approve(user, attempt, { refreshToken: issueRefresh, scope: options.scope })
    const callback = target.apply(await handleCallback(get(`/api/auth/callback?code=${code}&state=${attempt.state}`, target), deps()))
    const location = callback.headers.get('Location')!
    if (!location.startsWith('/api/auth/start')) return { start, callback, location }
    start = target.apply(await handleStart(get(location, target), deps()))
  }
  throw new Error('more than two rounds')
}

const token = async (body: Record<string, unknown>, target = jar, headers: Record<string, string> = {}) =>
  target.apply(await handleToken(post('/api/auth/token', body, target, headers), deps()))

describe('configuration', () => {
  it('without variables the endpoints do not exist (production with the GIS flow)', async () => {
    env = {}
    expect((await handleToken(post('/api/auth/token', { account: 'x' }, jar), deps())).status).toBe(404)
    expect((await handleStart(get('/api/auth/start', jar), deps())).status).toBe(404)
  })

  it('a partial configuration is unavailable (503), never a reason to end a session', async () => {
    env = testEnv({ DRIVEPAD_SID_KEY: undefined })
    const response = await handleToken(post('/api/auth/token', { account: 'x' }, jar), deps())
    expect(response.status).toBe(503)
    expect(await read(response)).toEqual({ error: 'auth_unavailable' })
    expect(response.headers.getSetCookie()).toEqual([])
  })
})

describe('start', () => {
  it('redirects to Google with PKCE S256, state, nonce, offline access and no forced consent', async () => {
    const response = jar.apply(await handleStart(get('/api/auth/start?hint=alice%40example.com', jar), deps()))
    expect(response.status).toBe(302)
    const url = new URL(response.headers.get('Location')!)
    const attempt = attemptIn(jar)
    const { createHash } = await import('node:crypto')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-123.apps.googleusercontent.com',
      redirect_uri: 'https://drivepad.test/api/auth/callback',
      response_type: 'code',
      scope: `openid ${DRIVE_FILE}`,
      access_type: 'offline',
      include_granted_scopes: 'true',
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
      code_challenge_method: 'S256',
      login_hint: 'alice@example.com',
    })
    const cookie = response.headers.getSetCookie()[0]
    expect(cookie).toMatch(/^__Host-dp_oauth=v1\./)
    expect(cookie).toContain('Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax')
  })

  it('choosing an account asks Google to show the account picker; consent only in a second round', async () => {
    const select = new URL((await handleStart(get('/api/auth/start?select=1', jar), deps())).headers.get('Location')!)
    expect(select.searchParams.get('prompt')).toBe('select_account')
    const consent = new URL((await handleStart(get('/api/auth/start?consent=1', jar), deps())).headers.get('Location')!)
    expect(consent.searchParams.get('prompt')).toBe('consent')
  })
})

describe('callback', () => {
  it('stores an encrypted session and redirects to the app without any token in the URL', async () => {
    const { callback, location } = await signIn(alice)
    expect(callback!.status).toBe(303)
    expect(location).toBe(`/?drivepad_auth=connected&sid=${sidFor(config(), alice.sub)}`)
    const session = sessionIn(jar, alice)!
    expect(session).toMatchObject({ sub: alice.sub, pid: alice.permissionId, email: alice.email, scopes: ['openid', DRIVE_FILE] })
    expect(jar.cookies.has(OAUTH_COOKIE)).toBe(false) // single use
    const setCookie = callback!.headers.getSetCookie().find((c) => c.startsWith(SESSION_PREFIX))!
    expect(setCookie).toContain('Path=/api/auth; Max-Age=15552000; HttpOnly; Secure; SameSite=Lax')
    expect(setCookie).not.toContain(session.rt)
  })

  it('a state that does not match, or is used twice, is refused', async () => {
    jar.apply(await handleStart(get('/api/auth/start', jar), deps()))
    const attempt = attemptIn(jar)
    const code = google.approve(alice, attempt)
    const copy = jar.header()
    const wrong = await handleCallback(get(`/api/auth/callback?code=${code}&state=other`, jar), deps())
    expect(params(wrong).get('code')).toBe('state')
    // Replaying the callback with a copy of the temporary cookie: the code was already used.
    const first = await handleCallback(new Request(`https://drivepad.test/api/auth/callback?code=${code}&state=${attempt.state}`, { headers: { Cookie: copy } }), deps())
    expect(params(first).get('drivepad_auth')).toBe('connected')
    const replay = await handleCallback(new Request(`https://drivepad.test/api/auth/callback?code=${code}&state=${attempt.state}`, { headers: { Cookie: copy } }), deps())
    expect(params(replay).get('code')).toBe('exchange')
  })

  it('an expired attempt (over 10 minutes) is refused', async () => {
    jar.apply(await handleStart(get('/api/auth/start', jar), deps()))
    const attempt = attemptIn(jar)
    const code = google.approve(alice, attempt)
    now += 11 * 60_000
    expect(params(await handleCallback(get(`/api/auth/callback?code=${code}&state=${attempt.state}`, jar), deps())).get('code')).toBe('state')
  })

  it('the user cancelling at Google returns to the app as cancelled', async () => {
    jar.apply(await handleStart(get('/api/auth/start', jar), deps()))
    const response = await handleCallback(get(`/api/auth/callback?error=access_denied&state=${attemptIn(jar).state}`, jar), deps())
    expect(params(response).get('drivepad_auth')).toBe('cancelled')
  })

  it('no refresh token: one consent round, without revoking anything; still none: no_refresh', async () => {
    const { location } = await signIn(alice, jar, { refreshToken: 'second-round' })
    expect(location).toContain('drivepad_auth=connected')
    expect(google.calls.some((c) => c.url.includes('/revoke'))).toBe(false)
    const starts = google.calls.filter((c) => c.form?.get('grant_type') === 'authorization_code')
    expect(starts).toHaveLength(2)

    const other = cookieJar()
    const never = await signIn(bob, other, { refreshToken: false })
    expect(never.location).toBe('/?drivepad_auth=error&code=no_refresh')
    expect(sessionIn(other, bob)).toBeNull()
  })

  it('the consent round keeps the same account (login hint from Drive)', async () => {
    jar.apply(await handleStart(get('/api/auth/start?select=1', jar), deps()))
    const attempt = attemptIn(jar)
    const code = google.approve(alice, attempt, { refreshToken: false })
    const callback = await handleCallback(get(`/api/auth/callback?code=${code}&state=${attempt.state}`, jar), deps())
    const next = new URL(callback.headers.get('Location')!, 'https://drivepad.test')
    expect(next.pathname).toBe('/api/auth/start')
    expect(Object.fromEntries(next.searchParams)).toEqual({ consent: '1', hint: alice.email, account: alice.permissionId })
  })

  it('scope: absent means "as requested" (accepted); present without drive.file is refused', async () => {
    expect((await signIn(alice, jar, { scope: '' })).location).toContain('connected')
    const other = cookieJar()
    expect((await signIn(bob, other, { scope: 'openid' })).location).toBe('/?drivepad_auth=error&code=scope')
    expect(sessionIn(other, bob)).toBeNull()
  })

  it('an ID token with the wrong nonce or a forged signature is refused', async () => {
    jar.apply(await handleStart(get('/api/auth/start', jar), deps()))
    const attempt = attemptIn(jar)
    const code = google.approve(alice, { ...attempt, nonce: 'another-nonce' })
    expect(params(await handleCallback(get(`/api/auth/callback?code=${code}&state=${attempt.state}`, jar), deps())).get('code')).toBe('identity')
  })

  it('reconnecting the same account reuses its cookie (same sid), whatever was typed as hint', async () => {
    await signIn(alice)
    const first = sessionIn(jar, alice)!
    now += 60_000
    await signIn(alice, jar, { query: '?hint=bob%40example.com' })
    const sessions = [...jar.cookies.keys()].filter((n) => n.startsWith(SESSION_PREFIX))
    expect(sessions).toEqual([cookieName(sidFor(config(), alice.sub))])
    expect(sessionIn(jar, alice)!.rt).not.toBe(first.rt)
    expect(sessionIn(jar, alice)!.createdAt).toBe(first.createdAt)
  })

  it('picking another account at Google never touches the cookie of the hinted account', async () => {
    await signIn(alice)
    const aliceBefore = jar.cookies.get(cookieName(sidFor(config(), alice.sub)))
    const { location } = await signIn(bob, jar, { query: `?hint=${encodeURIComponent(alice.email)}&account=${alice.permissionId}` })
    expect(location).toBe(`/?drivepad_auth=connected&sid=${sidFor(config(), bob.sub)}`)
    expect(jar.cookies.get(cookieName(sidFor(config(), alice.sub)))).toBe(aliceBefore)
  })

  it('the same Google identity with another Drive user is refused (identity_conflict)', async () => {
    await signIn(alice)
    const impostor = { ...alice, permissionId: 'pid-other' }
    const before = jar.header()
    expect((await signIn(impostor)).location).toBe('/?drivepad_auth=error&code=identity_conflict')
    expect(jar.header()).toBe(before)
  })

  it('five sessions: a sixth account is refused, none is removed; reconnecting one of them works', async () => {
    const users = Array.from({ length: 5 }, (_, i) => ({ sub: `sub-${i}`, permissionId: `pid-${i}`, email: `u${i}@example.com` }))
    for (const user of users) await signIn(user)
    const before = [...jar.cookies.keys()].filter((n) => n.startsWith(SESSION_PREFIX))
    expect(before).toHaveLength(5)
    const sixth = await signIn(alice)
    expect(params(sixth.start).get('code')).toBe('session_limit')
    expect([...jar.cookies.keys()].filter((n) => n.startsWith(SESSION_PREFIX))).toEqual(before)
    const again = await signIn(users[2], jar, { query: `?account=${users[2].permissionId}` })
    expect(again.location).toContain('connected')
  })
})

describe('token', () => {
  beforeEach(async () => {
    await signIn(alice)
  })

  it('returns an access token for the account; never the refresh token; no cookie write', async () => {
    const response = await token({ account: alice.permissionId })
    const body = await read(response) as Body
    expect(response.status).toBe(200)
    expect(body).toMatchObject({ permissionId: alice.permissionId, email: alice.email, expiresIn: 3599, identity: 'drive+id_token' })
    expect(body.accessToken).toMatch(/^at-/)
    expect(JSON.stringify(body)).not.toContain('rt-')
    expect(response.headers.getSetCookie()).toEqual([])
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('selects by sid too (right after the callback)', async () => {
    const response = await token({ sid: sidFor(config(), alice.sub) })
    expect((await read(response)).permissionId).toBe(alice.permissionId)
  })

  it('refresh response without scope: the scope granted at sign-in still applies', async () => {
    google.refreshExtras = { scope: undefined }
    expect((await token({ account: alice.permissionId })).status).toBe(200)
  })

  it('extra or reordered scopes are accepted', async () => {
    google.refreshExtras = { scope: `https://www.googleapis.com/auth/userinfo.email ${DRIVE_FILE}` }
    expect((await token({ account: alice.permissionId })).status).toBe(200)
  })

  it('a refresh response that lists scopes without drive.file is refused (scope)', async () => {
    google.refreshExtras = { scope: 'openid' }
    const response = await token({ account: alice.permissionId })
    expect(response.status).toBe(401)
    expect((await read(response)).error).toBe('scope')
  })

  it('Drive refusing the token for insufficient scope is refused (scope)', async () => {
    google.onAbout = () => new Response(JSON.stringify({ error: { details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } }), { status: 403 })
    expect((await read((await token({ account: alice.permissionId })))).error).toBe('scope')
  })

  it('no ID token in the refresh: identity confirmed by Drive alone', async () => {
    google.refreshExtras = { id_token: undefined }
    const response = await token({ account: alice.permissionId })
    expect(response.status).toBe(200)
    expect((await read(response)).identity).toBe('drive')
  })

  it('an ID token of another user, or a forged one, ends nothing silently: 401 identity', async () => {
    const { idToken } = await import('./testSupport.js')
    google.refreshExtras = { id_token: await idToken({ sub: bob.sub }) }
    expect((await read((await token({ account: alice.permissionId })))).error).toBe('identity')
    google.refreshExtras = { id_token: await idToken({ sub: alice.sub, forged: true }) }
    expect((await read((await token({ account: alice.permissionId })))).error).toBe('identity')
    // Refreshed ID tokens carry no nonce: not required.
    google.refreshExtras = { id_token: await idToken({ sub: alice.sub }) }
    expect((await token({ account: alice.permissionId })).status).toBe(200)
  })

  it('Drive naming another user is refused (identity) and the cookie is kept for the page to remove', async () => {
    google.onAbout = () => new Response(JSON.stringify({ user: { permissionId: 'pid-x', emailAddress: 'x@example.com' } }), { status: 200 })
    const response = await token({ account: alice.permissionId })
    expect(await read(response)).toEqual({ error: 'identity', sid: sidFor(config(), alice.sub) })
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('invalid_grant: 401 reauth, and the cookie is NOT deleted by this response', async () => {
    google.refreshTokens.clear()
    const response = await token({ account: alice.permissionId })
    expect(await read(response)).toEqual({ error: 'reauth', sid: sidFor(config(), alice.sub) })
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('Google down, slow or answering nonsense: 503, session untouched', async () => {
    for (const reply of ['network', new Response('oops', { status: 502 }), new Response('{}', { status: 200 }), new Response(null, { status: 429 })] as const) {
      google.onToken = () => (reply instanceof Response ? reply.clone() : reply)
      const response = await token({ account: alice.permissionId })
      expect(response.status).toBe(503)
      expect((await read(response)).error).toBe('upstream_unavailable')
      expect(response.headers.get('Retry-After')).toBe('30')
      expect(response.headers.getSetCookie()).toEqual([])
    }
    google.onToken = null
    google.onAbout = () => 'network'
    expect((await token({ account: alice.permissionId })).status).toBe(503)
  })

  it('a client configuration problem at Google (invalid_client) is unavailable, not a sign-out', async () => {
    env = testEnv({ GOOGLE_CLIENT_SECRET: 'wrong' })
    const response = await token({ account: alice.permissionId })
    expect(response.status).toBe(503)
    expect((await read(response)).error).toBe('auth_unavailable')
    // A configuration problem will not fix itself soon: browsers are asked to wait longer.
    expect(response.headers.get('Retry-After')).toBe('300')
  })

  it('rotation: a different refresh token is written to the cookie; the old one is no longer used', async () => {
    google.rotate = true
    const before = sessionIn(jar, alice)!.rt
    const response = await token({ account: alice.permissionId })
    expect(response.headers.getSetCookie()).toHaveLength(1)
    const after = sessionIn(jar, alice)!.rt
    expect(after).not.toBe(before)
    expect((await token({ account: alice.permissionId })).status).toBe(200)
  })

  it('rotation with two overlapping requests (no browser lock): the loser gets reauth, never another account', async () => {
    google.rotate = true
    const snapshot = jar.header()
    const first = await handleToken(post('/api/auth/token', { account: alice.permissionId }, null, { Cookie: snapshot }), deps())
    const second = await handleToken(post('/api/auth/token', { account: alice.permissionId }, null, { Cookie: snapshot }), deps())
    expect(first.status).toBe(200)
    expect((await read(second)).error).toBe('reauth')
    // Whichever cookie the browser keeps belongs to alice.
    jar.apply(first)
    expect(sessionIn(jar, alice)!.sub).toBe(alice.sub)
  })

  it('key rotation: a cookie sealed with an older key is read and rewritten with the new one', async () => {
    env = testEnv({ DRIVEPAD_SESSION_KEYS: `${KEY_B},${KEY_A}` })
    const response = await token({ account: alice.permissionId })
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toHaveLength(1)
    env = testEnv({ DRIVEPAD_SESSION_KEYS: KEY_B })
    expect((await token({ account: alice.permissionId })).status).toBe(200)
  })

  it('an old cookie (150+ days) is rewritten with a new expiry', async () => {
    now += 151 * 24 * 3600_000
    expect((await token({ account: alice.permissionId })).headers.getSetCookie()).toHaveLength(1)
  })

  it('key missing from this deployment (not retired): 503, cookie kept', async () => {
    env = testEnv({ DRIVEPAD_SESSION_KEYS: KEY_B })
    const response = await token({ account: alice.permissionId })
    expect(response.status).toBe(503)
    expect((await read(response)).error).toBe('auth_unavailable')
    expect(response.headers.getSetCookie()).toEqual([])
    env = testEnv()
    expect((await token({ account: alice.permissionId })).status).toBe(200)
  })

  it('key retired on purpose: 401 session_retired (the page then removes it)', async () => {
    const { fingerprint, parseKey } = await import('./crypto.js')
    env = testEnv({ DRIVEPAD_SESSION_KEYS: KEY_B, DRIVEPAD_RETIRED_KEY_IDS: fingerprint(parseKey(KEY_A)!) })
    const sid = sidFor(config(), alice.sub)
    expect(await read((await token({ sid })))).toEqual({ error: 'session_retired', sid })
  })

  it('altered or renamed cookie: 401 session_invalid; expired: session_expired', async () => {
    const sid = sidFor(config(), alice.sub)
    const name = cookieName(sid)
    const value = jar.cookies.get(name)!
    jar.cookies.set(name, value.slice(0, -4) + (value.endsWith('AAAA') ? 'BBBB' : 'AAAA'))
    expect((await read((await token({ sid })))).error).toBe('session_invalid')
    // Alice's sealed value moved under another (valid) name does not open.
    jar.cookies.set(name, value)
    const otherSid = sidFor(config(), bob.sub)
    jar.cookies.set(cookieName(otherSid), value)
    expect((await read((await token({ sid: otherSid })))).error).toBe('session_invalid')
    jar.cookies.delete(cookieName(otherSid))
    now += 181 * 24 * 3600_000
    expect((await read((await token({ sid })))).error).toBe('session_expired')
  })

  it('no session for the account: 401 no_session; asking sid of one account for another: 409', async () => {
    expect((await read((await token({ account: bob.permissionId })))).error).toBe('no_session')
    expect((await token({ sid: sidFor(config(), alice.sub), account: bob.permissionId })).status).toBe(409)
  })

  it('one account cookie never yields another account token (two accounts in one browser)', async () => {
    await signIn(bob)
    expect((await read((await token({ account: alice.permissionId })))).permissionId).toBe(alice.permissionId)
    expect((await read((await token({ account: bob.permissionId })))).permissionId).toBe(bob.permissionId)
  })

  it('CSRF: other origin, cross-site fetch, missing header, GET, wrong content type → refused before Google', async () => {
    const calls = google.calls.length
    const body = { account: alice.permissionId }
    expect((await token(body, jar, { Origin: 'https://evil.test' })).status).toBe(403)
    expect((await token(body, jar, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await token(body, jar, { 'X-DrivePad': '0' })).status).toBe(403)
    expect((await token(body, jar, { 'Content-Type': 'text/plain' })).status).toBe(415)
    expect((await handleToken(new Request('https://drivepad.test/api/auth/token', { headers: { Cookie: jar.header() } }), deps())).status).toBe(405)
    const big = await handleToken(post('/api/auth/token', { account: 'x'.repeat(2000) }, jar), deps())
    expect(big.status).toBe(413)
    expect(google.calls.length).toBe(calls)
  })
})

describe('logout (this device only)', () => {
  it('deletes the cookie and never contacts Google; another device keeps working', async () => {
    await signIn(alice)
    const otherDevice = cookieJar()
    await signIn(alice, otherDevice)
    const calls = google.calls.length
    const response = jar.apply(await handleLogout(post('/api/auth/logout', { sid: sidFor(config(), alice.sub) }, jar), deps()))
    expect(await read(response)).toEqual({ result: 'logged_out' })
    expect(google.calls.length).toBe(calls)
    expect(sessionIn(jar, alice)).toBeNull()
    expect((await token({ account: alice.permissionId }, otherDevice)).status).toBe(200)
  })
})

describe('revoke (every device)', () => {
  const revoke = (body: Record<string, unknown>, target = jar) => handleRevoke(post('/api/auth/revoke', body, target), deps())

  beforeEach(async () => {
    await signIn(alice)
  })

  it('requires explicit confirmation', async () => {
    const response = await revoke({ sid: sidFor(config(), alice.sub) })
    expect(response.status).toBe(400)
    expect(google.calls.some((c) => c.url.includes('/revoke'))).toBe(false)
  })

  it('accepted by Google: cookie deleted; the other device gets reauth on its next renewal', async () => {
    const otherDevice = cookieJar()
    await signIn(alice, otherDevice)
    const response = jar.apply(await revoke({ sid: sidFor(config(), alice.sub), confirm: true }))
    expect(await read(response)).toEqual({ result: 'revoked' })
    expect(sessionIn(jar, alice)).toBeNull()
    expect((await read((await token({ account: alice.permissionId }, otherDevice)))).error).toBe('reauth')
  })

  it('network failure or 5xx: pending, cookie and session kept', async () => {
    for (const reply of ['network', new Response(null, { status: 503 })] as const) {
      google.onRevoke = () => reply
      const response = jar.apply(await revoke({ sid: sidFor(config(), alice.sub), confirm: true }))
      expect(response.status).toBe(503)
      expect(await read(response)).toEqual({ result: 'pending' })
      expect(response.headers.getSetCookie()).toEqual([])
    }
    google.onRevoke = null
    expect((await token({ account: alice.permissionId })).status).toBe(200)
  })

  it('invalid_token: unconfirmed (not a success), cookie kept', async () => {
    google.refreshTokens.clear()
    const response = await revoke({ sid: sidFor(config(), alice.sub), confirm: true })
    expect(response.status).toBe(409)
    expect(await read(response)).toEqual({ result: 'unconfirmed' })
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('other refusal: failed, cookie kept', async () => {
    google.onRevoke = () => new Response(JSON.stringify({ error: 'unsupported_token_type' }), { status: 400 })
    const response = await revoke({ sid: sidFor(config(), alice.sub), confirm: true })
    expect(response.status).toBe(502)
    expect((await read(response)).result).toBe('failed')
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('a lost response, then a retry: never reported as revoked when Google says invalid_token', async () => {
    google.onRevoke = (form) => {
      google.refreshTokens.delete(form.get('token')!) // done at Google...
      return 'network' // ...but the answer never arrives
    }
    expect((await read((await revoke({ sid: sidFor(config(), alice.sub), confirm: true })))).result).toBe('pending')
    google.onRevoke = null
    expect((await read((await revoke({ sid: sidFor(config(), alice.sub), confirm: true })))).result).toBe('unconfirmed')
  })
})

describe('sessions list', () => {
  it('lists the sessions of this browser without any token', async () => {
    await signIn(alice)
    await signIn(bob)
    const response = await handleSessions(post('/api/auth/sessions', {}, jar), deps())
    const text = await response.text()
    expect(text).not.toMatch(/rt-|at-/)
    const body = JSON.parse(text)
    expect(body.max).toBe(5)
    expect(body.sessions.map((s: { email: string }) => s.email).sort()).toEqual([alice.email, bob.email])
  })
})

describe('the refresh token never reaches the page', () => {
  it('no response of any endpoint contains it, in the body or any header', async () => {
    const responses: Response[] = []
    const record = (r: Response) => (responses.push(r.clone()), jar.apply(r))
    const start = record(await handleStart(get('/api/auth/start', jar), deps()))
    const attempt = attemptIn(jar)
    void start
    const code = google.approve(alice, attempt)
    record(await handleCallback(get(`/api/auth/callback?code=${code}&state=${attempt.state}`, jar), deps()))
    google.rotate = true
    record(await handleToken(post('/api/auth/token', { account: alice.permissionId }, jar), deps()))
    record(await handleSessions(post('/api/auth/sessions', {}, jar), deps()))
    record(await handleRevoke(post('/api/auth/revoke', { sid: sidFor(config(), alice.sub), confirm: true }, jar), deps()))
    const issued = google.calls.flatMap((c) => (c.form?.get('refresh_token') ? [c.form.get('refresh_token')!] : []))
    issued.push(...google.refreshTokens.keys(), 'rt-sub-alice')
    for (const response of responses) {
      const text = (await response.text()) + JSON.stringify([...response.headers])
      for (const rt of issued) expect(text).not.toContain(rt)
      expect(text).not.toContain('secret-value-never-logged')
    }
  })
})
