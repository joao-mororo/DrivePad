import type { AuthConfig } from './config.js'
import { hmac, open, seal } from './crypto.js'
import { deleteCookie, serializeCookie } from './http.js'

/**
 * One cookie per Google account connected in this browser. The refresh token
 * lives only inside it, encrypted; it is never sent back to the page.
 */
export const SESSION_PREFIX = '__Secure-dp_s_'
export const SESSION_PATH = '/api/auth'
export const MAX_SESSIONS = 5
const DAY_S = 24 * 60 * 60
export const SESSION_MAX_AGE_S = 180 * DAY_S
/** A session written longer ago than this is rewritten (new expiry) on its next use. */
export const SESSION_REWRITE_AFTER_S = 150 * DAY_S
const SID = /^[A-Za-z0-9_-]{22}$/

export interface SessionData {
  v: 1
  /** Refresh token. */
  rt: string
  /** Google account identity (OpenID `sub`). */
  sub: string
  /** Drive permissionId: the key of the account's local data. */
  pid: string
  email: string
  /** Scopes granted at sign-in (used when a refresh response omits `scope`). */
  scopes: string[]
  /** Seconds since epoch. */
  createdAt: number
  writtenAt: number
}

export type SessionStatus = 'ok' | 'invalid' | 'retired' | 'expired' | 'unavailable'

export type StoredSession =
  | { sid: string; status: 'ok'; data: SessionData; primaryKey: boolean }
  | { sid: string; status: Exclude<SessionStatus, 'ok'> }

export const cookieName = (sid: string) => `${SESSION_PREFIX}${sid}`
export const isSid = (value: unknown): value is string => typeof value === 'string' && SID.test(value)

/** Deterministic per Google account: the same account always lands in the same cookie. */
export const sidFor = (config: AuthConfig, sub: string) => hmac(config.sidKey, `drivepad-sid:${sub}`).slice(0, 22)

function isSessionData(value: unknown): value is SessionData {
  const d = value as SessionData
  return (
    typeof d === 'object' &&
    d !== null &&
    d.v === 1 &&
    typeof d.rt === 'string' &&
    !!d.rt &&
    typeof d.sub === 'string' &&
    !!d.sub &&
    typeof d.pid === 'string' &&
    !!d.pid &&
    typeof d.email === 'string' &&
    Array.isArray(d.scopes) &&
    d.scopes.every((s) => typeof s === 'string') &&
    Number.isFinite(d.createdAt) &&
    Number.isFinite(d.writtenAt)
  )
}

export function readSession(config: AuthConfig, sid: string, value: string, nowS: number): StoredSession {
  const opened = open(cookieName(sid), value, config.keys, config.retiredKeyIds)
  if (opened.status !== 'ok') return { sid, status: opened.status }
  if (!isSessionData(opened.payload)) return { sid, status: 'invalid' }
  if (nowS - opened.payload.writtenAt > SESSION_MAX_AGE_S) return { sid, status: 'expired' }
  return { sid, status: 'ok', data: opened.payload, primaryKey: opened.primary }
}

/** Every session cookie of the request, classified. Malformed names are reported as invalid. */
export function readSessions(config: AuthConfig, cookies: Map<string, string>, nowS: number): StoredSession[] {
  const sessions: StoredSession[] = []
  for (const [name, value] of cookies) {
    if (!name.startsWith(SESSION_PREFIX)) continue
    const sid = name.slice(SESSION_PREFIX.length)
    sessions.push(isSid(sid) ? readSession(config, sid, value, nowS) : { sid, status: 'invalid' })
  }
  return sessions
}

export function writeSession(config: AuthConfig, sid: string, data: SessionData): string {
  return serializeCookie(cookieName(sid), seal(cookieName(sid), data, config.keys[0]), { path: SESSION_PATH, maxAge: SESSION_MAX_AGE_S })
}

export const removeSession = (sid: string) => deleteCookie(cookieName(sid), SESSION_PATH)
