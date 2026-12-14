import { describe, expect, it, vi } from 'vitest'
import { createAuthDiagnostics, type DiagnosticsEnv } from './authDiagnostics'

function memoryStorage() {
  const data = new Map<string, string>()
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data }
}

/** One "page load" sharing the tab's sessionStorage. */
function page(storage: ReturnType<typeof memoryStorage>, clock: { now: number }, overrides: Partial<DiagnosticsEnv> = {}) {
  let lifecycle: Parameters<NonNullable<DiagnosticsEnv['onLifecycle']>>[0] | null = null
  const log = vi.fn()
  const diagnostics = createAuthDiagnostics({
    storage,
    now: () => clock.now,
    visibility: () => 'visible',
    navigationType: () => 'navigate',
    wasDiscarded: () => false,
    online: () => true,
    log,
    onLifecycle: (handlers) => (lifecycle = handlers),
    ...overrides,
  })
  return { diagnostics, log, lifecycle: lifecycle! }
}

describe('auth diagnostics', () => {
  it('first page of the tab: a startup needs-auth is a new session', () => {
    const clock = { now: 1_000_000 }
    const { diagnostics } = page(memoryStorage(), clock)
    expect(diagnostics.recordNeedsAuth('startup', 'no-token')).toMatchObject({ verdict: 'new-session', previousPage: null })
  })

  it('reload: the previous page ended cleanly while its token was still valid', () => {
    const storage = memoryStorage()
    const clock = { now: 1_000_000 }
    const first = page(storage, clock)
    first.diagnostics.tokenIssued({ obtainedAt: clock.now, expiresInSec: 3599 })
    clock.now += 4 * 60_000
    first.lifecycle.pagehide()

    clock.now += 2_000
    const second = page(storage, clock, { navigationType: () => 'reload' })
    const entry = second.diagnostics.recordNeedsAuth('startup', 'no-token')
    expect(entry).toMatchObject({
      verdict: 'page-reload',
      navigationType: 'reload',
      previousPage: { endedCleanly: true, gapSec: 2, hadValidToken: true, tokenRemainingAtEndSec: 3599 - 240 },
    })
  })

  it('discarded tab and killed page are told apart from a reload', () => {
    const storage = memoryStorage()
    const clock = { now: 1_000_000 }
    const first = page(storage, clock)
    first.diagnostics.tokenIssued({ obtainedAt: clock.now, expiresInSec: 3599 })
    clock.now += 60_000
    first.lifecycle.hidden() // went to background, then never unloaded cleanly

    clock.now += 10 * 60_000
    const killed = page(storage, clock)
    expect(killed.diagnostics.recordNeedsAuth('startup', 'no-token')).toMatchObject({
      verdict: 'page-killed',
      previousPage: { endedCleanly: false, gapSec: 600, hadValidToken: true },
    })

    const discarded = page(storage, clock, { wasDiscarded: () => true })
    expect(discarded.diagnostics.recordNeedsAuth('startup', 'no-token').verdict).toBe('tab-discarded')
  })

  it('a page restored from the back/forward cache is not counted as ended', () => {
    const storage = memoryStorage()
    const clock = { now: 1_000_000 }
    const first = page(storage, clock)
    first.lifecycle.pagehide()
    first.lifecycle.resumed()
    const next = page(storage, clock)
    expect(next.diagnostics.recordNeedsAuth('startup', 'no-token').previousPage?.endedCleanly).toBe(false)
  })

  it('in-page losses carry token age, lifetime and the HTTP rejection', () => {
    const clock = { now: 1_000_000 }
    const { diagnostics, log } = page(memoryStorage(), clock)
    diagnostics.tokenIssued({ obtainedAt: clock.now, expiresInSec: 3599 })
    clock.now += 7 * 60_000
    diagnostics.authRejected({ httpStatus: 401, apiReason: 'authError', cause: 'rejected' })
    const entry = diagnostics.recordNeedsAuth('sync', 'rejected')
    expect(entry).toMatchObject({
      verdict: 'token-rejected-by-google',
      tokenAgeSec: 420,
      tokenExpiresInSec: 3599,
      tokenRemainingSec: 3599 - 420,
      httpStatus: 401,
      apiReason: 'authError',
      visibility: 'visible',
      online: true,
    })
    expect(log).toHaveBeenCalledWith(expect.any(String), entry)

    // The rejection is consumed by the entry that explains it.
    expect(diagnostics.recordNeedsAuth('sync', 'expired')).toMatchObject({ verdict: 'token-expired', httpStatus: null })
    expect(diagnostics.recordNeedsAuth('sync', 'scope').verdict).toBe('scope-insufficient')
    expect(diagnostics.recordNeedsAuth('sync', 'no-token').verdict).toBe('no-token-in-page')
  })

  it('entries survive the next page load and are capped', () => {
    const storage = memoryStorage()
    const clock = { now: 1_000_000 }
    const first = page(storage, clock)
    for (let i = 0; i < 40; i++) first.diagnostics.recordNeedsAuth('sync', 'expired')
    const second = page(storage, clock)
    expect(second.diagnostics.entries()).toHaveLength(30)
  })

  it('stores no personal data: only timings, reasons and page facts', () => {
    const storage = memoryStorage()
    const clock = { now: 1_000_000 }
    const { diagnostics } = page(storage, clock)
    diagnostics.tokenIssued({ obtainedAt: clock.now, expiresInSec: 3599 })
    diagnostics.authRejected({ httpStatus: 401, apiReason: 'authError', cause: 'rejected' })
    diagnostics.recordNeedsAuth('sync', 'rejected')
    const stored = [...storage.data.values()].join('\n')
    expect(stored).not.toMatch(/@|token"|Bearer|ya29/i)
  })

  it('works without storage (private mode) and never throws', () => {
    const clock = { now: 1 }
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    const { diagnostics } = page(broken as never, clock)
    expect(() => diagnostics.recordNeedsAuth('startup', 'no-token')).not.toThrow()
    expect(diagnostics.entries()).toEqual([])
  })
})
