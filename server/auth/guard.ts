import { json } from './http.js'

const MAX_BODY_BYTES = 1024

export type GuardResult = { ok: true; body: Record<string, unknown> } | { ok: false; response: Response }

/**
 * Checks every state-changing request (CSRF): POST only, from an allowed
 * origin, same-origin by Fetch Metadata when the browser sends it, with the
 * app's custom header and a small JSON body. A cross-site page cannot send
 * the custom header without a CORS preflight, which these endpoints never allow.
 */
export async function guardPost(request: Request, allowedOrigins: readonly string[]): Promise<GuardResult> {
  const fail = (status: number, error: string): GuardResult => ({ ok: false, response: json(status, { error }) })
  if (request.method !== 'POST') return fail(405, 'method')
  const origin = request.headers.get('Origin')
  if (!origin || !allowedOrigins.includes(origin)) return fail(403, 'origin')
  const site = request.headers.get('Sec-Fetch-Site')
  if (site !== null && site !== 'same-origin') return fail(403, 'origin')
  if (request.headers.get('X-DrivePad') !== '1') return fail(403, 'origin')
  if (!(request.headers.get('Content-Type') ?? '').toLowerCase().startsWith('application/json')) return fail(415, 'content_type')
  const declared = Number(request.headers.get('Content-Length') ?? '0')
  if (declared > MAX_BODY_BYTES) return fail(413, 'too_large')
  let text: string
  try {
    text = await request.text()
  } catch {
    return fail(400, 'body')
  }
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return fail(413, 'too_large')
  try {
    const body: unknown = text ? JSON.parse(text) : {}
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail(400, 'body')
    return { ok: true, body: body as Record<string, unknown> }
  } catch {
    return fail(400, 'body')
  }
}
