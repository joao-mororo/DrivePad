import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeGis } from '@/test/fakeGis'
import type { AuthRejection, TokenTiming } from './authDiagnostics'
import { AuthRequiredError, type AuthLossReason } from './driveErrors'
import { AuthCancelledError, createGoogleAuth, DRIVE_SCOPE, EXPIRY_MARGIN_MS } from './googleAuth'

let clock: number
let gis: ReturnType<typeof fakeGis>
function fakeDiagnostics() {
  return {
    tokenIssued: vi.fn<(timing: TokenTiming) => void>(),
    tokenCleared: vi.fn<() => void>(),
    authRejected: vi.fn<(rejection: Omit<AuthRejection, 'at'>) => void>(),
  }
}
let diagnostics: ReturnType<typeof fakeDiagnostics>

function setup(timeoutMs = 1000) {
  return createGoogleAuth('client-id', {
    now: () => clock,
    loadGis: async () => gis.oauth2,
    diagnostics,
    timeoutMs,
  })
}

/** Authorizes and lets Google answer with `token`. */
async function signIn(auth: ReturnType<typeof setup>, token = 'tok-1', expiresIn: number | string | undefined = 3599) {
  const done = auth.authorize({ loginHint: 'alice@example.com' })
  await vi.waitFor(() => expect(gis.popups.length).toBeGreaterThan(0))
  gis.grant(token, expiresIn)
  await done
}

const lossReason = (auth: ReturnType<typeof setup>) =>
  auth.getAccessToken().then(
    () => null,
    (e: unknown) => (e instanceof AuthRequiredError ? e.reason : 'other'),
  ) as Promise<AuthLossReason | 'other' | null>

beforeEach(() => {
  clock = Date.UTC(2026, 11, 14, 12)
  gis = fakeGis()
  diagnostics = fakeDiagnostics()
})
afterEach(() => vi.useRealTimers())

describe('token lifetime', () => {
  it('without authorization there is no token (reason no-token) and nothing is requested', async () => {
    const auth = setup()
    expect(await lossReason(auth)).toBe('no-token')
    expect(auth.hasValidToken()).toBe(false)
    expect(gis.popups).toHaveLength(0)
  })

  it('uses expires_in: valid until the margin before expiry, then expired', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1', 3599)
    expect(await auth.getAccessToken()).toBe('tok-1')

    clock += 3599_000 - EXPIRY_MARGIN_MS - 1
    expect(await auth.getAccessToken()).toBe('tok-1')
    expect(auth.hasValidToken()).toBe(true)

    clock += 1
    expect(auth.hasValidToken()).toBe(false)
    expect(await lossReason(auth)).toBe('expired')
    expect(await lossReason(auth)).toBe('expired') // stays explained until renewed
  })

  it('a short lifetime from Google is honoured (not assumed to be one hour)', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1', '300')
    clock += 300_000 - EXPIRY_MARGIN_MS
    expect(await lossReason(auth)).toBe('expired')
  })

  it('a missing or invalid expires_in falls back to one hour', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1', 'abc')
    clock += 3600_000 - EXPIRY_MARGIN_MS - 1
    expect(await auth.getAccessToken()).toBe('tok-1')
  })

  it('renewal after expiry: same account hint, no forced consent, new token used', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    clock += 3600_000
    expect(await lossReason(auth)).toBe('expired')

    await signIn(auth, 'tok-2')
    expect(await auth.getAccessToken()).toBe('tok-2')
    expect(gis.popups.at(-1)!.overrides).toEqual({ prompt: '', login_hint: 'alice@example.com' })
    expect(gis.popups.at(-1)!.config.scope).toBe(DRIVE_SCOPE)
  })

  it('diagnostics receive the timing of the token, never its value', async () => {
    const auth = setup()
    await signIn(auth, 'secret-token-value', 3599)
    expect(diagnostics.tokenIssued).toHaveBeenCalledWith({ obtainedAt: clock, expiresInSec: 3599 })
    auth.reportRejected('secret-token-value', 'auth', { httpStatus: 401, apiReason: 'authError' })
    const everything = JSON.stringify([diagnostics.tokenIssued.mock.calls, diagnostics.authRejected.mock.calls])
    expect(everything).not.toContain('secret-token-value')
  })
})

describe('tokens rejected by Google', () => {
  it('a 401 while the token is locally valid is "rejected", and the token is dropped', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    clock += 5 * 60_000
    expect(auth.reportRejected('tok-1', 'auth', { httpStatus: 401, apiReason: 'authError' })).toEqual({ stale: false, cause: 'rejected' })
    expect(auth.hasValidToken()).toBe(false)
    expect(await lossReason(auth)).toBe('rejected')
    expect(diagnostics.authRejected).toHaveBeenCalledWith({ httpStatus: 401, apiReason: 'authError', cause: 'rejected' })
    expect(diagnostics.tokenCleared).toHaveBeenCalledTimes(1)
  })

  it('a 401 at the very end of the lifetime is "expired", not a revocation', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1', 3599)
    clock += 3599_000 - EXPIRY_MARGIN_MS / 2 // a request started just before the margin
    expect(auth.reportRejected('tok-1', 'auth', { httpStatus: 401, apiReason: null })).toEqual({ stale: false, cause: 'expired' })
  })

  it('insufficient scope drops the token with reason scope', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    expect(auth.reportRejected('tok-1', 'scope', { httpStatus: 403, apiReason: 'insufficientPermissions' })).toEqual({
      stale: false,
      cause: 'scope',
    })
    expect(await lossReason(auth)).toBe('scope')
  })

  it('a rejection of an older token after renewal is stale: the new token is kept', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    await signIn(auth, 'tok-2')
    expect(auth.reportRejected('tok-1', 'auth', { httpStatus: 401, apiReason: null })).toEqual({ stale: true })
    expect(await auth.getAccessToken()).toBe('tok-2')
    expect(diagnostics.authRejected).not.toHaveBeenCalled()
  })

  it('a second rejection of the same token keeps the first cause', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    auth.reportRejected('tok-1', 'auth', { httpStatus: 401, apiReason: null })
    expect(auth.reportRejected('tok-1', 'auth', { httpStatus: 401, apiReason: null })).toEqual({ stale: false, cause: 'rejected' })
  })

  it('forget drops the token without contacting Google', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    auth.forget()
    expect(await lossReason(auth)).toBe('no-token')
  })
})

describe('authorization popup', () => {
  it('a second call while the popup is open joins it: one popup, both resolve', async () => {
    const auth = setup()
    const first = auth.authorize({ loginHint: 'alice@example.com' })
    const second = auth.authorize({ loginHint: 'alice@example.com' })
    await vi.waitFor(() => expect(gis.popups).toHaveLength(1))
    gis.grant('tok-1')
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    expect(gis.popups).toHaveLength(1)
    expect(await auth.getAccessToken()).toBe('tok-1')
  })

  it('a popup closed by the user rejects and allows a new attempt', async () => {
    const auth = setup()
    const attempt = auth.authorize()
    await vi.waitFor(() => expect(gis.popups).toHaveLength(1))
    gis.close('popup_closed')
    await expect(attempt).rejects.toBeInstanceOf(AuthCancelledError)

    await signIn(auth, 'tok-1')
    expect(gis.popups).toHaveLength(2)
  })

  it('a blocked popup is reported as such', async () => {
    const auth = setup()
    const attempt = auth.authorize()
    await vi.waitFor(() => expect(gis.popups).toHaveLength(1))
    gis.close('popup_failed_to_open')
    await expect(attempt).rejects.toThrow('bloqueou')
  })

  it('times out when Google never answers, and ignores a late answer', async () => {
    vi.useFakeTimers()
    const auth = setup(1000)
    const attempt = auth.authorize()
    const outcome = attempt.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(0)
    expect(gis.popups).toHaveLength(1)
    const stale = gis.popups[0]

    await vi.advanceTimersByTimeAsync(1000)
    expect(await outcome).toBeInstanceOf(AuthCancelledError)

    stale.config.callback({ access_token: 'late', expires_in: 3599, scope: DRIVE_SCOPE })
    expect(auth.hasValidToken()).toBe(false)

    // A new attempt opens a new popup (the abandoned one does not block it).
    const retry = auth.authorize()
    await vi.advanceTimersByTimeAsync(0)
    expect(gis.popups).toHaveLength(2)
    gis.grant('tok-2')
    await retry
    expect(await auth.getAccessToken()).toBe('tok-2')
  })

  it('a token without the Drive scope (unchecked by the user) is refused', async () => {
    const auth = setup()
    const attempt = auth.authorize()
    await vi.waitFor(() => expect(gis.popups).toHaveLength(1))
    gis.grant('tok-1', 3599, 'email profile')
    await expect(attempt).rejects.toBeInstanceOf(AuthCancelledError)
    expect(await lossReason(auth)).toBe('no-token')
  })

  it('an OAuth error in the response rejects without a token', async () => {
    const auth = setup()
    const attempt = auth.authorize()
    await vi.waitFor(() => expect(gis.popups).toHaveLength(1))
    gis.popups[0].config.callback({ error: 'access_denied' })
    await expect(attempt).rejects.toBeInstanceOf(AuthCancelledError)
    expect(auth.hasValidToken()).toBe(false)
  })
})

describe('replacing a token that still works', () => {
  it('the current token stays in use until the new one is verified', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    let release!: () => void
    const verify = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    const renewal = auth.authorize({ verify })
    await vi.waitFor(() => expect(gis.popups).toHaveLength(2))
    gis.grant('tok-2')
    await vi.waitFor(() => expect(verify).toHaveBeenCalledWith('tok-2'))
    expect(await auth.getAccessToken()).toBe('tok-1')
    release()
    await renewal
    expect(await auth.getAccessToken()).toBe('tok-2')
  })

  it.each(['popup_closed', 'popup_failed_to_open'] as const)('%s keeps the current token', async (type) => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    const renewal = auth.authorize()
    await vi.waitFor(() => expect(gis.popups).toHaveLength(2))
    gis.close(type)
    await expect(renewal).rejects.toBeInstanceOf(AuthCancelledError)
    expect(await auth.getAccessToken()).toBe('tok-1')
  })

  it('a sign-out during the authorization wins: the late token is not kept', async () => {
    const auth = setup()
    await signIn(auth, 'tok-1')
    const renewal = auth.authorize()
    await vi.waitFor(() => expect(gis.popups).toHaveLength(2))
    auth.forget()
    gis.grant('tok-2')
    await expect(renewal).rejects.toBeInstanceOf(AuthCancelledError)
    expect(auth.hasValidToken()).toBe(false)
  })
})

describe('preloading the sign-in script', () => {
  function counted(failures = 0) {
    const load = vi.fn(async () => {
      if (failures-- > 0) throw new Error('script blocked')
      return gis.oauth2
    })
    const init = vi.spyOn(gis.oauth2, 'initTokenClient')
    const auth = createGoogleAuth('client-id', { now: () => clock, loadGis: load, diagnostics, timeoutMs: 1000 })
    return { auth, load, init }
  }

  it('only loads the script: no window, no token, nothing notified', async () => {
    const { auth, load, init } = counted()
    const notified = vi.fn()
    auth.subscribe(notified)
    expect(await auth.preload()).toBe(true)
    expect(load).toHaveBeenCalledTimes(1)
    expect(init).not.toHaveBeenCalled()
    expect(gis.popups).toHaveLength(0)
    expect(notified).not.toHaveBeenCalled()
    expect(await lossReason(auth)).toBe('no-token')
  })

  it('once loaded, the click opens the window at once, within the click itself', async () => {
    const { auth, load } = counted()
    await auth.preload()
    const done = auth.authorize({ loginHint: 'alice@example.com' })
    // Synchronously: nothing is awaited between the click and the window.
    expect(gis.popups).toHaveLength(1)
    expect(gis.popups[0].overrides).toEqual({ prompt: '', login_hint: 'alice@example.com' })
    gis.grant('tok-1')
    await done
    expect(await auth.getAccessToken()).toBe('tok-1')
    expect(await auth.preload()).toBe(true)
    expect(load).toHaveBeenCalledTimes(1) // never downloaded twice
  })

  it('without preloading, the click still loads it and works as before', async () => {
    const { auth, load } = counted()
    const done = auth.authorize()
    expect(gis.popups).toHaveLength(0) // waits for the script first
    await vi.waitFor(() => expect(gis.popups).toHaveLength(1))
    gis.grant('tok-1')
    await done
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('a failure changes nothing and can be retried, by preloading again or by the click', async () => {
    const { auth, load } = counted(2)
    expect(await auth.preload()).toBe(false)
    expect(gis.popups).toHaveLength(0)
    expect(await lossReason(auth)).toBe('no-token')
    expect(await auth.preload()).toBe(false)
    const done = auth.authorize()
    await vi.waitFor(() => expect(gis.popups).toHaveLength(1))
    gis.grant('tok-1')
    await done
    expect(load).toHaveBeenCalledTimes(3)
    expect(await auth.getAccessToken()).toBe('tok-1')
  })
})
