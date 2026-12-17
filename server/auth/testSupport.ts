/** Test helpers for server/auth (never imported by api/). */
import { randomBytes } from 'node:crypto'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose'
import { DRIVE_FILE_SCOPE } from './config.js'

export const ORIGIN = 'https://drivepad.test'
export const CLIENT_ID = 'client-123.apps.googleusercontent.com'
export const newKey = () => randomBytes(32).toString('base64url')

export function testEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: 'secret-value-never-logged',
    DRIVEPAD_REDIRECT_URI: `${ORIGIN}/api/auth/callback`,
    DRIVEPAD_ALLOWED_ORIGINS: ORIGIN,
    DRIVEPAD_SESSION_KEYS: KEY_A,
    DRIVEPAD_SID_KEY: SID_KEY,
    ...overrides,
  }
}

export const KEY_A = newKey()
export const KEY_B = newKey()
export const SID_KEY = newKey()

// ---------- ID tokens ----------

const signing = await generateKeyPair('RS256')
const otherSigning = await generateKeyPair('RS256')
const publicJwk = { ...(await exportJWK(signing.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
export const jwks: JWTVerifyGetKey = createLocalJWKSet({ keys: [publicJwk] })

export interface IdTokenClaims {
  sub: string
  nonce?: string
  aud?: string
  iss?: string
  azp?: string
  email?: string
  /** Seconds from now. */
  expiresIn?: number
  /** Sign with a key Google never published. */
  forged?: boolean
}

export async function idToken(claims: IdTokenClaims): Promise<string> {
  const { sub, nonce, aud = CLIENT_ID, iss = 'https://accounts.google.com', azp, email, expiresIn = 3600, forged } = claims
  const jwt = new SignJWT({ ...(nonce ? { nonce } : {}), ...(azp ? { azp } : {}), ...(email ? { email } : {}) })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setSubject(sub)
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + expiresIn)
  return jwt.sign(forged ? otherSigning.privateKey : signing.privateKey)
}

// ---------- Fake Google ----------

export interface GoogleUser {
  sub: string
  permissionId: string
  email: string
}

export const alice: GoogleUser = { sub: 'sub-alice', permissionId: 'pid-alice', email: 'alice@example.com' }
export const bob: GoogleUser = { sub: 'sub-bob', permissionId: 'pid-bob', email: 'bob@example.com' }

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

type Reply = Response | 'network' | Promise<Response | 'network'>

/**
 * Google's token, revoke and Drive about endpoints. Every refresh token and
 * access token is tied to a user; behaviour can be overridden per test.
 */
export function fakeGoogle() {
  const calls: { url: string; form: URLSearchParams | null; authorization: string | null }[] = []
  const codes = new Map<string, { user: GoogleUser; nonce: string; verifier: string; refreshToken: string | null; scope?: string }>()
  const refreshTokens = new Map<string, GoogleUser>()
  const accessTokens = new Map<string, GoogleUser>()
  let counter = 0

  const google = {
    calls,
    refreshTokens,
    /** Overrides (return undefined to fall through to the default behaviour). */
    onToken: null as ((form: URLSearchParams) => Reply | undefined) | null,
    onRevoke: null as ((form: URLSearchParams) => Reply | undefined) | null,
    onAbout: null as ((user: GoogleUser | undefined) => Reply | undefined) | null,
    /** Fields added to (or, with undefined, removed from) every refresh response. */
    refreshExtras: {} as Record<string, unknown>,
    /** Rotate refresh tokens on every use (old one stops working). */
    rotate: false,

    issueRefreshToken(user: GoogleUser): string {
      const token = `rt-${user.sub}-${++counter}`
      refreshTokens.set(token, user)
      return token
    },

    /** What Google would send back to the callback after the user approves. */
    approve(user: GoogleUser, attempt: { nonce: string; verifier: string }, options: { refreshToken?: boolean; scope?: string } = {}): string {
      const code = `code-${++counter}`
      codes.set(code, {
        user,
        nonce: attempt.nonce,
        verifier: attempt.verifier,
        refreshToken: options.refreshToken === false ? null : google.issueRefreshToken(user),
        scope: options.scope,
      })
      return code
    },

    accessTokenFor(user: GoogleUser) {
      const token = `at-${user.sub}-${++counter}`
      accessTokens.set(token, user)
      return token
    },

    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      const form = typeof init?.body === 'object' && init.body instanceof URLSearchParams ? init.body : null
      const authorization = new Headers(init?.headers).get('Authorization')
      calls.push({ url, form, authorization })
      const resolveReply = async (reply: Reply) => {
        const value = await reply
        if (value === 'network') throw new TypeError('fetch failed')
        return value
      }

      if (url === 'https://oauth2.googleapis.com/token') {
        const override = google.onToken?.(form!)
        if (override) return resolveReply(override)
        if (form!.get('client_secret') !== 'secret-value-never-logged') return jsonResponse(401, { error: 'invalid_client' })
        if (form!.get('grant_type') === 'authorization_code') {
          const entry = codes.get(form!.get('code') ?? '')
          codes.delete(form!.get('code') ?? '') // a code works once
          if (!entry) return jsonResponse(400, { error: 'invalid_grant' })
          const { createHash } = await import('node:crypto')
          const challenge = createHash('sha256').update(form!.get('code_verifier') ?? '').digest('base64url')
          if (challenge !== createHash('sha256').update(entry.verifier).digest('base64url')) return jsonResponse(400, { error: 'invalid_grant' })
          return jsonResponse(200, {
            access_token: google.accessTokenFor(entry.user),
            expires_in: 3599,
            token_type: 'Bearer',
            ...(entry.scope === undefined ? { scope: `openid ${DRIVE_FILE_SCOPE}` } : entry.scope === '' ? {} : { scope: entry.scope }),
            id_token: await idToken({ sub: entry.user.sub, nonce: entry.nonce }),
            ...(entry.refreshToken ? { refresh_token: entry.refreshToken } : {}),
          })
        }
        const user = refreshTokens.get(form!.get('refresh_token') ?? '')
        if (!user) return jsonResponse(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })
        let rotated: string | undefined
        if (google.rotate) {
          refreshTokens.delete(form!.get('refresh_token')!)
          rotated = google.issueRefreshToken(user)
        }
        const body: Record<string, unknown> = {
          access_token: google.accessTokenFor(user),
          expires_in: 3599,
          token_type: 'Bearer',
          scope: `${DRIVE_FILE_SCOPE} openid`,
          id_token: await idToken({ sub: user.sub }),
          ...(rotated ? { refresh_token: rotated } : {}),
        }
        for (const [key, value] of Object.entries(google.refreshExtras)) {
          if (value === undefined) delete body[key]
          else body[key] = value
        }
        return jsonResponse(200, body)
      }

      if (url === 'https://oauth2.googleapis.com/revoke') {
        const override = google.onRevoke?.(form!)
        if (override) return resolveReply(override)
        const token = form!.get('token') ?? ''
        const user = refreshTokens.get(token)
        if (!user) return jsonResponse(400, { error: 'invalid_token' })
        // Revoking ends the whole grant of this user: every refresh token.
        for (const [rt, owner] of refreshTokens) if (owner.sub === user.sub) refreshTokens.delete(rt)
        return new Response(null, { status: 200 })
      }

      if (url.startsWith('https://www.googleapis.com/drive/v3/about')) {
        const user = accessTokens.get((authorization ?? '').replace(/^Bearer /, ''))
        const override = google.onAbout?.(user)
        if (override) return resolveReply(override)
        if (!user) return jsonResponse(401, { error: { code: 401 } })
        return jsonResponse(200, { user: { permissionId: user.permissionId, emailAddress: user.email } })
      }
      throw new Error(`unexpected request: ${url}`)
    }) as typeof fetch,
  }
  return google
}

export type FakeGoogle = ReturnType<typeof fakeGoogle>

// ---------- Browser ----------

/** A cookie jar that applies Set-Cookie like a browser (by name; Max-Age=0 deletes). */
export function cookieJar() {
  const cookies = new Map<string, string>()
  return {
    cookies,
    header: () => [...cookies].map(([n, v]) => `${n}=${v}`).join('; '),
    apply(response: Response) {
      for (const line of response.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split(';').map((s) => s.trim())
        const index = pair.indexOf('=')
        const name = pair.slice(0, index)
        const value = pair.slice(index + 1)
        if (attributes.some((a) => /^max-age=0$/i.test(a))) cookies.delete(name)
        else cookies.set(name, value)
      }
      return response
    },
  }
}

export type CookieJar = ReturnType<typeof cookieJar>

export function post(path: string, body: unknown, jar: CookieJar | null, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
      'X-DrivePad': '1',
      'Content-Type': 'application/json',
      ...(jar ? { Cookie: jar.header() } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

export function get(pathAndQuery: string, jar: CookieJar | null): Request {
  return new Request(`${ORIGIN}${pathAndQuery}`, { headers: jar ? { Cookie: jar.header() } : {} })
}
