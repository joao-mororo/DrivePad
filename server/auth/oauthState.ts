import type { AuthConfig } from './config.js'
import { open, randomToken, safeEqual, seal, sha256 } from './crypto.js'
import { deleteCookie, serializeCookie } from './http.js'

/**
 * Short-lived cookie that carries one authorization attempt from /start to
 * /callback: state (CSRF), nonce (ID token replay) and the PKCE verifier.
 * SameSite=Lax: it must be sent on the top-level GET navigation back from
 * Google, which is cross-site. Consumed (deleted) by the first callback.
 */
export const OAUTH_COOKIE = '__Host-dp_oauth'
const OAUTH_PATH = '/'
export const OAUTH_MAX_AGE_S = 600

export interface OAuthAttempt {
  state: string
  nonce: string
  verifier: string
  /** 1: plain authorization; 2: retry with prompt=consent because no refresh token came back. */
  round: 1 | 2
  createdAt: number
}

export function newAttempt(round: 1 | 2, nowS: number): OAuthAttempt {
  return { state: randomToken(), nonce: randomToken(), verifier: randomToken(32), round, createdAt: nowS }
}

/** PKCE S256 challenge for a verifier (RFC 7636). */
export const challengeFor = (verifier: string) => sha256(verifier)

export function attemptCookie(config: AuthConfig, attempt: OAuthAttempt): string {
  return serializeCookie(OAUTH_COOKIE, seal(OAUTH_COOKIE, attempt, config.keys[0]), { path: OAUTH_PATH, maxAge: OAUTH_MAX_AGE_S })
}

export const clearAttempt = () => deleteCookie(OAUTH_COOKIE, OAUTH_PATH)

/**
 * The attempt matching `state`, or null (missing, altered, expired, or another
 * attempt's state). The caller always clears the cookie: a state works once.
 */
export function consumeAttempt(config: AuthConfig, value: string | undefined, state: string | null, nowS: number): OAuthAttempt | null {
  if (!value || !state) return null
  const opened = open(OAUTH_COOKIE, value, config.keys, config.retiredKeyIds)
  if (opened.status !== 'ok') return null
  const attempt = opened.payload as OAuthAttempt
  if (
    typeof attempt?.state !== 'string' ||
    typeof attempt.nonce !== 'string' ||
    typeof attempt.verifier !== 'string' ||
    (attempt.round !== 1 && attempt.round !== 2) ||
    !Number.isFinite(attempt.createdAt)
  ) {
    return null
  }
  if (nowS - attempt.createdAt > OAUTH_MAX_AGE_S || nowS < attempt.createdAt - 60) return null
  return safeEqual(attempt.state, state) ? attempt : null
}
