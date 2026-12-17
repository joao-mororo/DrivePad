import { fingerprint, parseKey } from './crypto.js'

/** The two scopes the server flow asks for (docs/ARCHITECTURE.md §7.2). */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
export const REQUESTED_SCOPES = ['openid', DRIVE_FILE_SCOPE] as const

/**
 * Longest a function may run, in seconds. Must match `maxDuration` in vercel.json:
 * the browser keeps its lock until this much time has passed (serverAuth.ts).
 */
export const FUNCTION_MAX_DURATION_S = 15
/** Every call to Google gets at most this long, so a function ends well before the platform limit. */
export const GOOGLE_CALL_TIMEOUT_MS = 4_000

export interface AuthConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
  /** Exact origins allowed to call the POST endpoints (e.g. https://app.example.com). */
  allowedOrigins: string[]
  /** First key encrypts; every key decrypts. */
  keys: { id: string; key: Buffer }[]
  /** Fingerprints of keys removed on purpose: cookies sealed with them are ended. */
  retiredKeyIds: Set<string>
  /** Names session cookies (HMAC of the Google `sub`). Never rotated. */
  sidKey: Buffer
}

export type ConfigResult =
  /** No server sign-in in this deployment (production while the GIS flow is used): endpoints answer 404. */
  | { status: 'disabled' }
  /** Partly or wrongly configured: an operator mistake, never a reason to end a session. */
  | { status: 'invalid'; problems: string[] }
  | { status: 'ok'; config: AuthConfig }

const VARIABLES = [
  'GOOGLE_CLIENT_SECRET',
  'DRIVEPAD_REDIRECT_URI',
  'DRIVEPAD_ALLOWED_ORIGINS',
  'DRIVEPAD_SESSION_KEYS',
  'DRIVEPAD_SID_KEY',
] as const

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

/** Reads the configuration. Never includes secret values in `problems`. */
export function readConfig(env: Record<string, string | undefined>): ConfigResult {
  const present = VARIABLES.filter((name) => env[name]?.trim())
  if (present.length === 0) return { status: 'disabled' }

  const problems: string[] = VARIABLES.filter((name) => !env[name]?.trim()).map((name) => `${name} ausente`)
  const clientId = (env.GOOGLE_CLIENT_ID ?? env.VITE_GOOGLE_CLIENT_ID ?? '').trim()
  if (!clientId) problems.push('GOOGLE_CLIENT_ID ausente')

  let redirectUri = ''
  try {
    const url = new URL(env.DRIVEPAD_REDIRECT_URI ?? '')
    if (url.protocol !== 'https:' && url.hostname !== 'localhost') problems.push('DRIVEPAD_REDIRECT_URI deve usar https')
    redirectUri = url.toString()
  } catch {
    if (env.DRIVEPAD_REDIRECT_URI) problems.push('DRIVEPAD_REDIRECT_URI inválido')
  }

  const allowedOrigins: string[] = []
  for (const origin of list(env.DRIVEPAD_ALLOWED_ORIGINS)) {
    try {
      const url = new URL(origin)
      if (url.origin !== origin) throw new Error()
      allowedOrigins.push(url.origin)
    } catch {
      problems.push('DRIVEPAD_ALLOWED_ORIGINS contém uma origem inválida')
    }
  }

  const keys: AuthConfig['keys'] = []
  for (const encoded of list(env.DRIVEPAD_SESSION_KEYS)) {
    const key = parseKey(encoded)
    if (!key) problems.push('DRIVEPAD_SESSION_KEYS contém uma chave que não tem 32 bytes')
    else keys.push({ id: fingerprint(key), key })
  }
  const sidKey = parseKey(env.DRIVEPAD_SID_KEY ?? '')
  if (env.DRIVEPAD_SID_KEY && !sidKey) problems.push('DRIVEPAD_SID_KEY não tem 32 bytes')

  const retiredKeyIds = new Set(list(env.DRIVEPAD_RETIRED_KEY_IDS))
  if (keys.some((k) => retiredKeyIds.has(k.id))) problems.push('Uma chave em uso também está em DRIVEPAD_RETIRED_KEY_IDS')

  if (problems.length > 0 || !sidKey) return { status: 'invalid', problems }
  return {
    status: 'ok',
    config: { clientId, clientSecret: env.GOOGLE_CLIENT_SECRET!.trim(), redirectUri, allowedOrigins, keys, retiredKeyIds, sidKey },
  }
}
