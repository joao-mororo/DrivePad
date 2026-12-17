import { GOOGLE_CALL_TIMEOUT_MS } from './config.js'

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)'

export type Fetch = typeof fetch

export interface TokenSet {
  accessToken: string
  expiresIn: number
  refreshToken: string | null
  idToken: string | null
  /** Raw `scope` of the response (may be absent: see scopes.ts). */
  scope: unknown
}

export type TokenResult =
  | { status: 'ok'; tokens: TokenSet }
  /** The grant or refresh token is no longer valid (revoked, expired, or a reused code). */
  | { status: 'invalid_grant' }
  /** Google refused the request for another reason (bad client configuration): not the user's fault. */
  | { status: 'rejected'; error: string }
  /** Network, timeout, 5xx, 429 or a response that does not make sense: try again later. */
  | { status: 'unavailable' }

export type AboutResult =
  | { status: 'ok'; permissionId: string; email: string }
  | { status: 'scope' }
  | { status: 'auth' }
  | { status: 'unavailable' }

export type RevokeResult = { status: 'revoked' } | { status: 'invalid_token' } | { status: 'failed'; error: string } | { status: 'unavailable' }

const timeout = () => AbortSignal.timeout(GOOGLE_CALL_TIMEOUT_MS)

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const str = (value: unknown) => (typeof value === 'string' && value ? value : null)

function toTokenSet(body: Record<string, unknown>): TokenSet | null {
  const accessToken = str(body.access_token)
  const tokenType = str(body.token_type)
  if (!accessToken || (tokenType !== null && tokenType.toLowerCase() !== 'bearer')) return null
  const expiresIn = Number(body.expires_in)
  return {
    accessToken,
    // expires_in is only RECOMMENDED (RFC 6749 §5.1): same default as the browser flow.
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600,
    refreshToken: str(body.refresh_token),
    idToken: str(body.id_token),
    scope: body.scope,
  }
}

async function tokenRequest(fetchImpl: Fetch, form: Record<string, string>): Promise<TokenResult> {
  let response: Response
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
      signal: timeout(),
    })
  } catch {
    return { status: 'unavailable' }
  }
  const body = await readJson(response)
  if (response.ok) {
    const tokens = body && toTokenSet(body)
    return tokens ? { status: 'ok', tokens } : { status: 'unavailable' }
  }
  if (response.status === 429 || response.status >= 500) return { status: 'unavailable' }
  const error = str(body?.error) ?? `http_${response.status}`
  return error === 'invalid_grant' ? { status: 'invalid_grant' } : { status: 'rejected', error }
}

export interface GoogleClient {
  exchangeCode(input: { code: string; verifier: string; redirectUri: string }): Promise<TokenResult>
  refresh(refreshToken: string): Promise<TokenResult>
  revoke(token: string): Promise<RevokeResult>
  about(accessToken: string): Promise<AboutResult>
}

export function createGoogleClient(clientId: string, clientSecret: string, fetchImpl: Fetch = fetch): GoogleClient {
  return {
    exchangeCode: ({ code, verifier, redirectUri }) =>
      tokenRequest(fetchImpl, {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
      }),

    refresh: (refreshToken) =>
      tokenRequest(fetchImpl, {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),

    async revoke(token) {
      let response: Response
      try {
        response = await fetchImpl(REVOKE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token }),
          signal: timeout(),
        })
      } catch {
        return { status: 'unavailable' }
      }
      if (response.ok) return { status: 'revoked' }
      if (response.status === 429 || response.status >= 500) return { status: 'unavailable' }
      const error = str((await readJson(response))?.error) ?? `http_${response.status}`
      return error === 'invalid_token' ? { status: 'invalid_token' } : { status: 'failed', error }
    },

    async about(accessToken) {
      let response: Response
      try {
        response = await fetchImpl(ABOUT_URL, { headers: { Authorization: `Bearer ${accessToken}` }, signal: timeout() })
      } catch {
        return { status: 'unavailable' }
      }
      const body = await readJson(response)
      if (response.ok) {
        const user = body?.user as Record<string, unknown> | undefined
        const permissionId = str(user?.permissionId)
        const email = str(user?.emailAddress)
        return permissionId && email ? { status: 'ok', permissionId, email } : { status: 'unavailable' }
      }
      if (response.status === 401) return { status: 'auth' }
      if (response.status === 403) {
        const error = body?.error as { details?: { reason?: string }[] } | undefined
        if ((error?.details ?? []).some((d) => d.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')) return { status: 'scope' }
      }
      return { status: 'unavailable' }
    },
  }
}
