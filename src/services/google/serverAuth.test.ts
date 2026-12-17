import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDriveClient } from './driveClient'
import { AuthRequiredError, DriveApiError, authLossOf } from './driveErrors'
import { AuthCancelledError } from './googleAuth'
import { setBeforeAuthNavigation } from './navigationGuard'
import { AuthServiceUnavailableError, createServerAuth, parseRetryAfter, SERVER_AUTH_TIMINGS, type LockManagerLike } from './serverAuth'

/** Web Locks of one browser: exclusive per name, FIFO, waiting can be aborted. */
function fakeLocks() {
  const queues = new Map<string, (() => void)[]>()
  const held = new Set<string>()
  const stats = { active: 0, maxActive: 0 }
  const manager: LockManagerLike = {
    request(name, { signal }, callback) {
      return new Promise((resolve, reject) => {
        const run = () => {
          held.add(name)
          stats.active++
          stats.maxActive = Math.max(stats.maxActive, stats.active)
          Promise.resolve()
            .then(callback)
            .then(resolve, reject)
            .finally(() => {
              stats.active--
              held.delete(name)
              queues.get(name)?.shift()?.()
            })
        }
        if (!held.has(name)) return run()
        const queue = queues.get(name) ?? []
        queues.set(name, queue)
        queue.push(run)
        signal?.addEventListener('abort', () => {
          const index = queue.indexOf(run)
          if (index >= 0) {
            queue.splice(index, 1)
            reject(new DOMException('aborted', 'AbortError'))
          }
        })
      })
    },
  }
  return { manager, stats }
}

type Reply = { status: number; body?: unknown } | 'network' | 'hang'

/** The /api/auth endpoints, scripted per test. Records every call. */
function fakeServer() {
  const calls: { path: string; body: Record<string, unknown>; at: number; headers: Headers; credentials?: string }[] = []
  let handler: (path: string, body: Record<string, unknown>) => Reply = () => ({ status: 500 })
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ path, body, at: Date.now(), headers: new Headers(init?.headers), credentials: init?.credentials })
    const reply = handler(path, body)
    if (reply === 'network') throw new TypeError('Failed to fetch')
    if (reply === 'hang') {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
    }
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status })
  }) as typeof fetch
  return {
    calls,
    fetch: fetchImpl,
    on(fn: typeof handler) {
      handler = fn
    },
  }
}

const ok = (n: number, account = 'pid-alice') => ({
  status: 200,
  body: { accessToken: `at-${n}`, expiresIn: 3600, permissionId: account, email: 'alice@example.com', sid: 'sid-alice-0000000000000' },
})

let server: ReturnType<typeof fakeServer>
let locks: ReturnType<typeof fakeLocks>

beforeEach(() => {
  vi.useFakeTimers()
  server = fakeServer()
  locks = fakeLocks()
})

afterEach(() => {
  vi.useRealTimers()
  setBeforeAuthNavigation(null)
})

const make = (overrides: Partial<Parameters<typeof createServerAuth>[0]> = {}) =>
  createServerAuth({ locks: locks.manager, fetch: server.fetch, navigate: () => {}, ...overrides })

describe('tokens', () => {
  it('without a session bound to this page there is no token and no request', async () => {
    const auth = make()
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError)
    expect(server.calls).toEqual([])
  })

  it('resume binds the session; the token is reused until close to expiry, then renewed for the same account', async () => {
    let n = 0
    server.on(() => ok(++n))
    const auth = make()
    await auth.resume({ sid: 'sid-alice-0000000000000' })
    expect(await auth.getAccessToken()).toBe('at-1')
    expect(await auth.getAccessToken()).toBe('at-1')
    expect(server.calls[0]).toMatchObject({ path: '/api/auth/token', body: { sid: 'sid-alice-0000000000000' }, credentials: 'same-origin' })
    expect(server.calls[0].headers.get('X-DrivePad')).toBe('1')
    vi.advanceTimersByTime(3600_000 - 59_000)
    expect(await auth.getAccessToken()).toBe('at-2')
    expect(server.calls[1].body).toEqual({ account: 'pid-alice' })
  })

  it('never accepts a token of another account than the one asked for', async () => {
    server.on(() => ok(1, 'pid-bob'))
    const auth = make()
    await expect(auth.resume({ account: 'pid-alice' })).rejects.toBeInstanceOf(DriveApiError)
    expect(auth.hasValidToken()).toBe(false)
  })

  it('a disconnect during the renewal never brings the token back', async () => {
    let release!: () => void
    server.on(() => ok(1))
    const auth = make({
      fetch: (async (...args: Parameters<typeof fetch>) => {
        await new Promise<void>((resolve) => (release = resolve))
        return server.fetch(...args)
      }) as typeof fetch,
    })
    const pending = auth.resume({ account: 'pid-alice' })
    await vi.advanceTimersByTimeAsync(0)
    auth.forget()
    release()
    await expect(pending).rejects.toBeInstanceOf(AuthRequiredError)
    expect(auth.hasValidToken()).toBe(false)
  })
})

describe('concurrency (Web Locks, browser-side only)', () => {
  it('two tabs renewing at once: requests never overlap', async () => {
    let n = 0
    let inFlight = 0
    let maxInFlight = 0
    const slowFetch = (async (...args: Parameters<typeof fetch>) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 500))
      inFlight--
      return server.fetch(...args)
    }) as typeof fetch
    server.on(() => ok(++n))
    const tabA = make({ fetch: slowFetch })
    const tabB = make({ fetch: slowFetch })
    const both = Promise.all([tabA.resume({ account: 'pid-alice' }), tabB.resume({ account: 'pid-alice' })])
    await vi.advanceTimersByTimeAsync(2_000)
    await both
    expect(maxInFlight).toBe(1)
    expect(locks.stats.maxActive).toBe(1)
  })

  it('in one tab, simultaneous callers share one renewal', async () => {
    let n = 0
    server.on(() => ok(++n))
    const auth = make()
    await auth.resume({ account: 'pid-alice' })
    vi.advanceTimersByTime(3600_000)
    const tokens = await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()])
    expect(tokens).toEqual(['at-2', 'at-2', 'at-2'])
    expect(server.calls).toHaveLength(2)
  })

  it('without Web Locks nothing is sent: a temporary error, the session is preserved', async () => {
    server.on(() => ok(1))
    const auth = make({ locks: null })
    const error = await auth.resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DriveApiError)
    expect((error as DriveApiError).retryable).toBe(true)
    expect(authLossOf(error)).toBeNull()
    expect(server.calls).toEqual([])
  })

  it('the lock not free within the wait: temporary error, nothing sent (never renews without the lock)', async () => {
    const auth = make()
    let releaseHolder!: () => void
    void locks.manager.request('drivepad:server-auth', { mode: 'exclusive' }, () => new Promise<void>((resolve) => (releaseHolder = resolve)))
    server.on(() => ok(1))
    const attempt = auth.resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.lockWaitMs + 1)
    const error = await attempt
    expect(error).toBeInstanceOf(DriveApiError)
    expect(String((error as Error).message)).toContain('auth_busy')
    expect(server.calls).toEqual([])
    releaseHolder()
  })

  it('no answer (network): the lock is kept until the function has certainly ended', async () => {
    server.on(() => 'network')
    const tabA = make()
    const tabB = make()
    const a = tabA.resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(10)
    server.on(() => ok(2))
    const b = tabB.resume({ account: 'pid-alice' })
    await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.holdAfterUnknownMs - 1_000)
    expect(server.calls).toHaveLength(1) // B still waits: A's function may be running
    await vi.advanceTimersByTimeAsync(2_000)
    expect(authLossOf(await a)).toBeNull() // temporary, not an authorization loss
    await b
    expect(server.calls).toHaveLength(2)
    expect(server.calls[1].at - server.calls[0].at).toBeGreaterThanOrEqual(SERVER_AUTH_TIMINGS.holdAfterUnknownMs)
  })

  it('a request that hangs is abandoned, and the lock is still held past the function limit', async () => {
    server.on(() => 'hang')
    const tabA = make()
    const tabB = make()
    const a = tabA.resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(10)
    server.on(() => ok(2))
    const b = tabB.resume({ account: 'pid-alice' })
    await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.requestTimeoutMs + 100)
    expect(server.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.holdAfterUnknownMs)
    expect((await a) as DriveApiError).toBeInstanceOf(DriveApiError)
    await b
    expect(server.calls[1].at - server.calls[0].at).toBeGreaterThanOrEqual(SERVER_AUTH_TIMINGS.holdAfterUnknownMs)
  })

  it('the timings keep the hold beyond the function limit and the wait beyond the hold', () => {
    expect(SERVER_AUTH_TIMINGS.holdAfterUnknownMs).toBeGreaterThan(15_000)
    expect(SERVER_AUTH_TIMINGS.lockWaitMs).toBeGreaterThan(SERVER_AUTH_TIMINGS.holdAfterUnknownMs)
  })
})

describe('answers of the server', () => {
  it('invalid_grant twice: the dead session is removed (logout, under the lock) and the user must authorize', async () => {
    server.on((path) => (path === '/api/auth/token' ? { status: 401, body: { error: 'reauth', sid: 'sid-alice-0000000000000' } } : { status: 200, body: { result: 'logged_out' } }))
    const auth = make()
    const error = await auth.resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    expect(authLossOf(error)).toBe('rejected')
    expect(server.calls.map((c) => c.path)).toEqual(['/api/auth/token', '/api/auth/token', '/api/auth/logout'])
    expect(server.calls[2].body).toEqual({ sid: 'sid-alice-0000000000000' })
  })

  it('invalid_grant once, then fine: the session is kept', async () => {
    let first = true
    server.on(() => {
      if (first) {
        first = false
        return { status: 401, body: { error: 'reauth', sid: 's' } }
      }
      return ok(2)
    })
    expect(await make().resume({ account: 'pid-alice' })).toEqual({ permissionId: 'pid-alice', email: 'alice@example.com' })
  })

  it('scope: authorization lost with reason scope; the session cookie is not removed', async () => {
    server.on(() => ({ status: 401, body: { error: 'scope', sid: 's' } }))
    const error = await make().resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    expect(authLossOf(error)).toBe('scope')
    expect(server.calls.map((c) => c.path)).toEqual(['/api/auth/token'])
  })

  it('503, 404, 409, unreadable body, missing fields: temporary, never an authorization loss', async () => {
    for (const reply of [
      { status: 503, body: { error: 'auth_unavailable' } },
      { status: 404 },
      { status: 409, body: { error: 'account_mismatch' } },
      { status: 200, body: { accessToken: '' } },
    ]) {
      server.on(() => reply)
      const error = await make().resume({ account: 'pid-alice' }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(DriveApiError)
      expect(authLossOf(error)).toBeNull()
    }
  })

  it('a token refused by Drive is dropped and the request retried once with a renewed one', async () => {
    let n = 0
    server.on(() => ok(++n))
    const auth = make()
    await auth.resume({ account: 'pid-alice' })
    const seen: string[] = []
    const drive = createDriveClient({
      getAccessToken: () => auth.getAccessToken(),
      onTokenRejected: (token, kind, info) => auth.reportRejected(token, kind, info),
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const token = new Headers(init?.headers).get('Authorization')!
        seen.push(token)
        if (token === 'Bearer at-1') return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 })
        return new Response(JSON.stringify({ user: { permissionId: 'pid-alice', emailAddress: 'a', displayName: 'A' } }), { status: 200 })
      }) as typeof fetch,
    })
    expect((await drive.getUser()).permissionId).toBe('pid-alice')
    expect(seen).toEqual(['Bearer at-1', 'Bearer at-2'])
  })
})

describe('temporary failures carry what automatic retries need', () => {
  it('503 with Retry-After: an AuthServiceUnavailableError with the code and the wait, never an authorization loss', async () => {
    const auth = make({
      fetch: (async () =>
        new Response(JSON.stringify({ error: 'upstream_unavailable' }), { status: 503, headers: { 'Retry-After': '30' } })) as typeof fetch,
    })
    const error = await auth.resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AuthServiceUnavailableError)
    expect(error).toBeInstanceOf(DriveApiError) // sync keeps treating it as retryable
    expect(error).toMatchObject({ code: 'upstream_unavailable', retryAfterMs: 30_000, status: 503, retryable: true })
    expect(authLossOf(error)).toBeNull()
  })

  it('lock not obtained: code auth_busy; no answer: code no_answer (network)', async () => {
    void locks.manager.request('drivepad:server-auth', { mode: 'exclusive' }, () => new Promise<void>(() => {}))
    const busy = make().resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.lockWaitMs + 1)
    expect(await busy).toMatchObject({ code: 'auth_busy' })

    locks = fakeLocks()
    server.on(() => 'network')
    const none = make().resume({ account: 'pid-alice' }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.holdAfterUnknownMs + 1)
    expect(await none).toMatchObject({ code: 'no_answer', kind: 'network', retryAfterMs: null })
  })

  it('Retry-After in seconds or as a date; anything else is ignored', () => {
    const now = Date.parse('2026-12-17T12:00:00Z')
    expect(parseRetryAfter('120', now)).toBe(120_000)
    expect(parseRetryAfter('Thu, 17 Dec 2026 12:01:00 GMT', now)).toBe(60_000)
    expect(parseRetryAfter('Thu, 17 Dec 2026 11:00:00 GMT', now)).toBe(0)
    expect(parseRetryAfter(null, now)).toBeNull()
    expect(parseRetryAfter('soon', now)).toBeNull()
  })
})

describe('leaving the page for Google', () => {
  it('stores what is typed first; refuses to leave if it cannot', async () => {
    const navigate = vi.fn()
    setBeforeAuthNavigation(async () => false)
    await expect(make({ navigate }).authorize({ selectAccount: true })).rejects.toBeInstanceOf(AuthCancelledError)
    expect(navigate).not.toHaveBeenCalled()

    setBeforeAuthNavigation(async () => true)
    void make({ navigate }).authorize({ loginHint: 'alice@example.com', accountId: 'pid-alice' })
    await vi.advanceTimersByTimeAsync(0)
    expect(navigate).toHaveBeenCalledWith('/api/auth/start?hint=alice%40example.com&account=pid-alice')
  })
})

describe('disconnecting', () => {
  it('this device: only /logout, never /revoke', async () => {
    server.on((path) => (path === '/api/auth/token' ? ok(1) : { status: 200, body: { result: 'logged_out' } }))
    const auth = make()
    await auth.resume({ account: 'pid-alice' })
    await auth.logoutDevice('pid-alice')
    expect(server.calls.map((c) => c.path)).toEqual(['/api/auth/token', '/api/auth/logout'])
    expect(auth.hasValidToken()).toBe(false)
  })

  it('sign-out (generic) never revokes either', async () => {
    server.on((path) => (path === '/api/auth/token' ? ok(1) : { status: 200, body: { result: 'logged_out' } }))
    const auth = make()
    await auth.resume({ account: 'pid-alice' })
    await auth.signOut()
    expect(server.calls.some((c) => c.path === '/api/auth/revoke')).toBe(false)
  })

  it('a failed device logout changes nothing locally', async () => {
    server.on((path) => (path === '/api/auth/token' ? ok(1) : 'network'))
    const auth = make()
    await auth.resume({ account: 'pid-alice' })
    const attempt = auth.logoutDevice('pid-alice').catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.holdAfterUnknownMs + 10)
    expect(await attempt).toBeInstanceOf(DriveApiError)
    expect(auth.hasValidToken()).toBe(true)
  })

  it('revoke: each answer maps to one outcome; only "revoked" forgets the session', async () => {
    const cases: [Reply, string][] = [
      [{ status: 409, body: { result: 'unconfirmed' } }, 'unconfirmed'],
      [{ status: 503, body: { result: 'pending' } }, 'pending'],
      [{ status: 502, body: { result: 'failed' } }, 'failed'],
      ['network', 'pending'],
      [{ status: 200, body: { result: 'revoked' } }, 'revoked'],
    ]
    for (const [reply, expected] of cases) {
      server.on((path) => (path === '/api/auth/token' ? ok(1) : reply))
      const auth = make()
      await auth.resume({ account: 'pid-alice' })
      const outcome = auth.revoke('pid-alice')
      await vi.advanceTimersByTimeAsync(SERVER_AUTH_TIMINGS.holdAfterUnknownMs + 10)
      expect(await outcome).toBe(expected)
      expect(auth.hasValidToken()).toBe(expected !== 'revoked')
      const revokeCall = server.calls.findLast((c) => c.path === '/api/auth/revoke')!
      expect(revokeCall.body).toEqual({ sid: 'sid-alice-0000000000000', confirm: true })
    }
  })
})
