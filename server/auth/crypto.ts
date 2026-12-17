import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Authenticated encryption of cookie contents (AES-256-GCM).
 *
 * Format: `v1.<kid>.<iv>.<ciphertext+tag>` (base64url). `kid` is a fingerprint of
 * the key itself, not a free label: if a key's value is changed by mistake, its
 * cookies show up as "key unavailable" (kept), never as "tampered" (deleted).
 * The cookie name is authenticated data, so a value moved to another cookie
 * name does not open.
 */
const VERSION = 'v1'
const IV_BYTES = 12
const TAG_BYTES = 16

export interface Key {
  id: string
  key: Buffer
}

export type OpenResult =
  | { status: 'ok'; payload: unknown; keyId: string; primary: boolean }
  /** Not ours or altered: malformed, or a known key failed to authenticate it. Can be deleted. */
  | { status: 'invalid' }
  /** Sealed with a key retired on purpose. The session is over. */
  | { status: 'retired' }
  /**
   * Sealed with a key this deployment does not have (and that was not retired),
   * or a newer format (rollback). Possibly a configuration error: never deleted.
   */
  | { status: 'unavailable' }

const b64url = (buffer: Buffer) => buffer.toString('base64url')

/** A 32-byte key given as base64 or base64url, or null. */
export function parseKey(encoded: string): Buffer | null {
  const text = encoded.trim()
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null
  const key = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  return key.length === 32 ? key : null
}

/** Public identifier of a key: reveals nothing about it. */
export function fingerprint(key: Buffer): string {
  return b64url(createHash('sha256').update(key).digest()).slice(0, 8)
}

export function randomToken(bytes = 32): string {
  return b64url(randomBytes(bytes))
}

export function sha256(text: string): string {
  return b64url(createHash('sha256').update(text).digest())
}

export function hmac(key: Buffer, text: string): string {
  return b64url(createHmac('sha256', key).update(text).digest())
}

/** Constant-time comparison of two strings. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

const aad = (name: string) => Buffer.from(`${name}|${VERSION}`)

export function seal(name: string, payload: unknown, key: Key): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key.key, iv)
  cipher.setAAD(aad(name))
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()])
  return [VERSION, key.id, b64url(iv), b64url(data)].join('.')
}

export function open(name: string, value: string, keys: readonly Key[], retired: ReadonlySet<string>): OpenResult {
  const parts = value.split('.')
  const version = parts[0] ?? ''
  if (/^v\d+$/.test(version) && version !== VERSION) return { status: 'unavailable' }
  if (version !== VERSION || parts.length !== 4) return { status: 'invalid' }
  const [, keyId, ivText, dataText] = parts
  if (retired.has(keyId)) return { status: 'retired' }
  const index = keys.findIndex((k) => k.id === keyId)
  if (index < 0) return { status: 'unavailable' }

  const iv = Buffer.from(ivText, 'base64url')
  const data = Buffer.from(dataText, 'base64url')
  if (iv.length !== IV_BYTES || data.length <= TAG_BYTES) return { status: 'invalid' }
  try {
    const decipher = createDecipheriv('aes-256-gcm', keys[index].key, iv)
    decipher.setAAD(aad(name))
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES))
    const text = Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]).toString('utf8')
    return { status: 'ok', payload: JSON.parse(text), keyId, primary: index === 0 }
  } catch {
    return { status: 'invalid' }
  }
}
