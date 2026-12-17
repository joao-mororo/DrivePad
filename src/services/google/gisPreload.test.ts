import { describe, expect, it, vi } from 'vitest'
import type { DriveAccount } from '@/types/google'
import { fakeGis } from '@/test/fakeGis'
import type { AccountState } from './accountService'
import { createGisPreloader } from './gisPreload'
import { createGoogleAuth } from './googleAuth'

const alice = { accountId: 'alice', email: 'alice@example.com' } as DriveAccount

function setup({ state = { status: 'disconnected' } as AccountState, online = true, results = [true] } = {}) {
  const env = { state, online }
  const listeners = new Set<() => void>()
  const account = {
    getState: () => env.state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
  const preload = vi.fn(async () => results.shift() ?? true)
  const preloader = createGisPreloader({ auth: { preload }, account, isOnline: () => env.online })
  const set = (next: AccountState) => {
    env.state = next
    listeners.forEach((l) => l())
  }
  return { env, preload, preloader, set, listeners }
}
const settle = () => new Promise((resolve) => setTimeout(resolve))

describe('preloading the sign-in script', () => {
  it('without an account nothing is downloaded, not even when one is being connected for the first time', async () => {
    const { preload, preloader, set } = setup()
    preloader.start()
    set({ status: 'connecting', account: null })
    set({ status: 'disconnected' })
    await settle()
    expect(preload).not.toHaveBeenCalled()
  })

  it('offline nothing is downloaded; it happens when the connection comes back', async () => {
    const { env, preload, preloader } = setup({ state: { status: 'needs-auth', account: alice }, online: false })
    preloader.start()
    await settle()
    expect(preload).not.toHaveBeenCalled()
    env.online = true
    preloader.attempt() // the 'online' event
    await settle()
    expect(preload).toHaveBeenCalledTimes(1)
  })

  it('a remembered account loads it once, however often the account changes afterwards', async () => {
    const { preload, preloader, set } = setup()
    preloader.start()
    set({ status: 'needs-auth', account: alice, reason: 'no-token' })
    set({ status: 'needs-auth', account: alice, reason: 'no-token' }) // while the first one is still loading
    await settle()
    set({ status: 'needs-auth', account: alice, reason: 'expired' })
    preloader.attempt()
    await settle()
    expect(preload).toHaveBeenCalledTimes(1)
  })

  it('after a failure it tries again only on the next change or reconnection', async () => {
    const { preload, preloader, set, env } = setup({ state: { status: 'needs-auth', account: alice }, results: [false, true] })
    const before = env.state
    preloader.start()
    await settle()
    expect(preload).toHaveBeenCalledTimes(1)
    expect(env.state).toBe(before) // the account is untouched
    preloader.attempt()
    await settle()
    expect(preload).toHaveBeenCalledTimes(2)
    set({ status: 'needs-auth', account: alice, reason: 'expired' })
    await settle()
    expect(preload).toHaveBeenCalledTimes(2)
  })

  it('without an OAuth client in this build, nothing happens', () => {
    const listeners = new Set<() => void>()
    const preloader = createGisPreloader({
      auth: null,
      account: { getState: () => ({ status: 'unconfigured' }), subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)) },
    })
    expect(() => preloader.start()).not.toThrow()
  })

  it('stopping it stops listening to the account', () => {
    const { preloader, listeners } = setup()
    preloader.start()
    expect(listeners.size).toBe(1)
    preloader.stop()
    expect(listeners.size).toBe(0)
  })

  it('with the real auth and Google, it never opens a window nor asks for a token', async () => {
    const gis = fakeGis()
    const init = vi.spyOn(gis.oauth2, 'initTokenClient')
    const auth = createGoogleAuth('client-id', { loadGis: async () => gis.oauth2 })
    const preloader = createGisPreloader({
      auth,
      account: { getState: () => ({ status: 'needs-auth', account: alice }), subscribe: () => () => undefined },
      isOnline: () => true,
    })
    preloader.start()
    await settle()
    expect(init).not.toHaveBeenCalled()
    expect(gis.popups).toHaveLength(0)
    expect(auth.hasValidToken()).toBe(false)
  })
})
