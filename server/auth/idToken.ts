import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose'

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']
const GOOGLE_JWKS = new URL('https://www.googleapis.com/oauth2/v3/certs')

export interface VerifiedIdToken {
  sub: string
  email: string | null
}

export type IdTokenResult =
  | { status: 'ok'; token: VerifiedIdToken }
  /** Signature, issuer, audience, expiry or nonce is wrong. */
  | { status: 'invalid'; reason: string }
  /** Google's public keys could not be fetched: retry later. */
  | { status: 'unavailable' }

export interface IdTokenVerifier {
  /**
   * Sign-in: `nonce` must match the one sent in the authorization request.
   * Refresh: pass `nonce: null`. A refreshed ID token SHOULD NOT carry a nonce
   * (OpenID Connect Core §12.2) and the original one is not kept, so it is not
   * checked; nor is any claim other than iss, aud, azp, exp, iat and sub.
   */
  verify(idToken: string, nonce: string | null): Promise<IdTokenResult>
}

let remote: JWTVerifyGetKey | null = null

export function createIdTokenVerifier(clientId: string, keys: JWTVerifyGetKey = (remote ??= createRemoteJWKSet(GOOGLE_JWKS, { timeoutDuration: 4_000 }))): IdTokenVerifier {
  return {
    async verify(idToken, nonce) {
      try {
        const { payload } = await jwtVerify(idToken, keys, {
          issuer: GOOGLE_ISSUERS,
          audience: clientId,
          algorithms: ['RS256'],
          clockTolerance: 60,
          requiredClaims: ['sub', 'exp', 'iat'],
        })
        if (payload.azp !== undefined && payload.azp !== clientId) return { status: 'invalid', reason: 'azp' }
        if (nonce !== null && payload.nonce !== nonce) return { status: 'invalid', reason: 'nonce' }
        if (typeof payload.sub !== 'string' || !payload.sub) return { status: 'invalid', reason: 'sub' }
        return { status: 'ok', token: { sub: payload.sub, email: typeof payload.email === 'string' ? payload.email : null } }
      } catch (error) {
        if (error instanceof errors.JWKSTimeout || (error instanceof errors.JOSEError && error.code === 'ERR_JWKS_INVALID')) {
          return { status: 'unavailable' }
        }
        if (error instanceof errors.JOSEError) return { status: 'invalid', reason: error.code }
        // Fetching the keys failed (network): not a verdict on the token.
        return { status: 'unavailable' }
      }
    },
  }
}
