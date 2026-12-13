import { registerSW } from 'virtual:pwa-register'
import type { PrepareResult } from './updateGuard'

export interface AppUpdateState {
  /** A new version is installed and waiting for the user's go-ahead. */
  needRefresh: boolean
  /** Another window applied the update; this one still runs the old code (safely). */
  updatedElsewhere: boolean
  /** The app shell is cached: the app now opens without a connection. */
  offlineReady: boolean
  applying: boolean
}

const UPDATE_CHECK_MS = 60 * 60_000

let state: AppUpdateState = { needRefresh: false, updatedElsewhere: false, offlineReady: false, applying: false }
const listeners = new Set<() => void>()
const set = (patch: Partial<AppUpdateState>) => {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

let updateSW: ((reloadPage?: boolean) => Promise<void>) | null = null
/** Set while this window applies an update: how to make sure nothing is lost before reloading. */
let prepareReload: (() => Promise<PrepareResult>) | null = null
let started = false
/** Fallback reload armed by `apply` in case the new worker never takes control. */
let fallbackReload: ReturnType<typeof setTimeout> | undefined

async function reloadSafely() {
  // One attempt at a time: a reload that was refused (unsaved text) must not fire later on its own.
  clearTimeout(fallbackReload)
  fallbackReload = undefined
  const result = prepareReload ? await prepareReload() : { ok: true as const }
  if (result.ok) window.location.reload()
  else set({ applying: false })
}

/**
 * Registers the service worker (production builds only). Any failure here
 * only costs the offline cache: editing and sync never depend on it.
 */
export function startServiceWorker(): void {
  if (started || import.meta.env.DEV || !('serviceWorker' in navigator)) return
  started = true
  try {
    updateSW = registerSW({
      immediate: true,
      onNeedRefresh: () => set({ needRefresh: true }),
      onOfflineReady: () => set({ offlineReady: true }),
      // The new worker took control. Only the window that asked for it reloads;
      // others keep running (their code is already loaded) and offer a reload.
      onNeedReload: () => {
        if (prepareReload) void reloadSafely()
        else set({ needRefresh: false, updatedElsewhere: true })
      },
      onRegisteredSW: (_url, registration) => {
        if (!registration) return
        let lastCheck = Date.now()
        const check = () => {
          if (document.visibilityState !== 'visible' || !navigator.onLine) return
          lastCheck = Date.now()
          registration.update().catch(() => {}) // offline or server down: try again later
        }
        setInterval(check, UPDATE_CHECK_MS)
        document.addEventListener('visibilitychange', () => {
          if (Date.now() - lastCheck > UPDATE_CHECK_MS) check()
        })
      },
      onRegisterError: (error) => console.warn('Service worker unavailable; the app works without the offline cache.', error),
    })
  } catch (error) {
    console.warn('Service worker registration failed', error)
  }
}

export const appUpdate = {
  getState: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },

  /**
   * Applies the waiting version: saves everything first (`prepare`), then
   * activates the new worker and reloads. Returns why it did not proceed.
   */
  async apply(prepare: () => Promise<PrepareResult>): Promise<PrepareResult> {
    set({ applying: true })
    const result = await prepare()
    if (!result.ok) {
      set({ applying: false })
      return result
    }
    prepareReload = prepare
    if (state.updatedElsewhere || !updateSW) {
      await reloadSafely()
      return result
    }
    await updateSW(true)
    // If the new worker never takes control (e.g. it was already replaced), reload anyway.
    fallbackReload = setTimeout(() => void reloadSafely(), 10_000)
    return result
  },
}
