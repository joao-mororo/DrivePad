import { describe, expect, it } from 'vitest'
import { readConfig } from './config.js'
import { fingerprint, open, parseKey, seal } from './crypto.js'
import { createIdTokenVerifier } from './idToken.js'
import { grantedAfterRefresh, grantedAtSignIn, hasDriveFile } from './scopes.js'
import { CLIENT_ID, idToken, jwks, KEY_A, KEY_B, testEnv } from './testSupport.js'

const key = (encoded: string) => ({ id: fingerprint(parseKey(encoded)!), key: parseKey(encoded)! })
const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file'

describe('cookie encryption', () => {
  const a = key(KEY_A)
  const b = key(KEY_B)

  it('opens what it sealed, tells whether the key is the primary one', () => {
    const value = seal('c', { x: 1 }, a)
    expect(value).toMatch(/^v1\.[\w-]{8}\.[\w-]+\.[\w-]+$/)
    expect(open('c', value, [a, b], new Set())).toEqual({ status: 'ok', payload: { x: 1 }, keyId: a.id, primary: true })
    expect(open('c', value, [b, a], new Set())).toMatchObject({ status: 'ok', primary: false })
  })

  it('altered data, another cookie name, garbage → invalid', () => {
    const value = seal('c', { x: 1 }, a)
    const parts = value.split('.')
    const flipped = [...parts.slice(0, 3), parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA')].join('.')
    expect(open('c', flipped, [a], new Set()).status).toBe('invalid')
    expect(open('other', value, [a], new Set()).status).toBe('invalid')
    expect(open('c', 'garbage', [a], new Set()).status).toBe('invalid')
    expect(open('c', 'v1.only.three', [a], new Set()).status).toBe('invalid')
  })

  it('retired key → retired; unknown key or newer format → unavailable (never deleted)', () => {
    const value = seal('c', { x: 1 }, a)
    expect(open('c', value, [b], new Set([a.id])).status).toBe('retired')
    expect(open('c', value, [b], new Set()).status).toBe('unavailable')
    expect(open('c', value.replace(/^v1\./, 'v2.'), [a], new Set()).status).toBe('unavailable')
  })

  it('a key changed by mistake gets another fingerprint: unavailable, not "tampered"', () => {
    const value = seal('c', { x: 1 }, a)
    const changed = key(KEY_B)
    expect(changed.id).not.toBe(a.id)
    expect(open('c', value, [changed], new Set()).status).toBe('unavailable')
  })

  it('keys must be 32 bytes (base64 or base64url)', () => {
    expect(parseKey(KEY_A)).toHaveLength(32)
    expect(parseKey(Buffer.alloc(32).toString('base64'))).toHaveLength(32)
    expect(parseKey(Buffer.alloc(16).toString('base64'))).toBeNull()
    expect(parseKey('not a key!')).toBeNull()
  })
})

describe('configuration', () => {
  it('reports problems by variable name only, never values', () => {
    const result = readConfig(testEnv({ DRIVEPAD_SESSION_KEYS: 'short', DRIVEPAD_ALLOWED_ORIGINS: 'https://a.test/path' }))
    expect(result.status).toBe('invalid')
    const text = JSON.stringify(result)
    expect(text).not.toContain('secret-value-never-logged')
    expect(text).not.toContain('short')
  })

  it('a key in use cannot also be retired', () => {
    expect(readConfig(testEnv({ DRIVEPAD_RETIRED_KEY_IDS: key(KEY_A).id })).status).toBe('invalid')
  })

  it('falls back to the client ID of the browser build', () => {
    const result = readConfig(testEnv({ GOOGLE_CLIENT_ID: undefined, VITE_GOOGLE_CLIENT_ID: 'from-vite' }))
    expect(result.status === 'ok' && result.config.clientId).toBe('from-vite')
  })
})

describe('scopes (RFC 6749 §5.1, §6)', () => {
  it('absent scope means the requested one at sign-in and the stored one on refresh', () => {
    expect(grantedAtSignIn(undefined, ['openid', DRIVE_FILE])).toEqual(['openid', DRIVE_FILE])
    expect(grantedAfterRefresh(undefined, [DRIVE_FILE])).toEqual([DRIVE_FILE])
  })

  it('present scope is taken as is, in any order, extras allowed', () => {
    expect(hasDriveFile(grantedAfterRefresh(`email ${DRIVE_FILE} openid`, ['openid']))).toBe(true)
    expect(hasDriveFile(grantedAfterRefresh('openid', [DRIVE_FILE]))).toBe(false)
    expect(hasDriveFile(grantedAfterRefresh('https://www.googleapis.com/auth/drive.file.extra', [DRIVE_FILE]))).toBe(false)
  })
})

describe('ID token verification', () => {
  const verifier = createIdTokenVerifier(CLIENT_ID, jwks)

  it('sign-in: valid with the right nonce; refused with another nonce or none', async () => {
    expect(await verifier.verify(await idToken({ sub: 's', nonce: 'n1' }), 'n1')).toEqual({ status: 'ok', token: { sub: 's', email: null } })
    expect((await verifier.verify(await idToken({ sub: 's', nonce: 'n2' }), 'n1')).status).toBe('invalid')
    expect((await verifier.verify(await idToken({ sub: 's' }), 'n1')).status).toBe('invalid')
  })

  it('refresh (nonce null): a token without nonce is fine', async () => {
    expect((await verifier.verify(await idToken({ sub: 's' }), null)).status).toBe('ok')
  })

  it('wrong audience, issuer, authorized party, expired or forged → invalid', async () => {
    for (const claims of [{ aud: 'other' }, { iss: 'https://evil.test' }, { azp: 'other' }, { expiresIn: -120 }, { forged: true }]) {
      expect((await verifier.verify(await idToken({ sub: 's', ...claims }), null)).status).toBe('invalid')
    }
    expect((await verifier.verify(await idToken({ sub: 's', iss: 'accounts.google.com' }), null)).status).toBe('ok')
  })

  it("Google's keys unreachable → unavailable (not a verdict on the token)", async () => {
    const offline = createIdTokenVerifier(CLIENT_ID, async () => {
      throw new TypeError('fetch failed')
    })
    expect((await offline.verify(await idToken({ sub: 's' }), null)).status).toBe('unavailable')
  })
})
