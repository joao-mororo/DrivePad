/** Headers sent with every /api/auth response: nothing here may be cached or leak through Referer. */
const BASE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

export interface CookieOptions {
  path: string
  maxAge: number
  /** `__Host-` and `__Secure-` cookies require Secure; every cookie here is HttpOnly and SameSite=Lax. */
}

export function serializeCookie(name: string, value: string, { path, maxAge }: CookieOptions): string {
  return `${name}=${value}; Path=${path}; Max-Age=${Math.max(0, Math.floor(maxAge))}; HttpOnly; Secure; SameSite=Lax`
}

export function deleteCookie(name: string, path: string): string {
  return serializeCookie(name, '', { path, maxAge: 0 })
}

/** Cookies of the request, by name. Values are never logged. */
export function parseCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>()
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    if (name && !cookies.has(name)) cookies.set(name, part.slice(index + 1).trim())
  }
  return cookies
}

function withHeaders(init: ResponseInit, cookies: readonly string[]): Headers {
  const headers = new Headers(init.headers)
  for (const [name, value] of Object.entries(BASE_HEADERS)) headers.set(name, value)
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return headers
}

export function json(status: number, body: unknown, cookies: readonly string[] = []): Response {
  const headers = withHeaders({ headers: { 'Content-Type': 'application/json; charset=utf-8' } }, cookies)
  return new Response(JSON.stringify(body), { status, headers })
}

/** Redirect to a path of this app (never to a URL taken from the request). */
export function redirect(location: string, cookies: readonly string[] = [], status = 303): Response {
  const headers = withHeaders({ headers: { Location: location } }, cookies)
  return new Response(null, { status, headers })
}

export const notFound = () => json(404, { error: 'not_found' })

/**
 * Seconds the browser should wait before trying again after a 503:
 * Google slow or down (short), or this deployment misconfigured (long).
 */
export const RETRY_AFTER_S = { upstream: 30, configuration: 300 } as const

/** 503 with Retry-After, so automatic retries in the browser slow down. */
export function unavailable(body: Record<string, unknown>, retryAfterS: number): Response {
  const response = json(503, body)
  response.headers.set('Retry-After', String(Math.max(1, Math.round(retryAfterS))))
  return response
}

/** Where the app is told how a sign-in ended. `code` is always one of a fixed set. */
export function appRedirect(result: 'connected' | 'cancelled' | 'error', extra: Record<string, string>, cookies: readonly string[]): Response {
  const params = new URLSearchParams({ drivepad_auth: result, ...extra })
  return redirect(`/?${params}`, cookies)
}
