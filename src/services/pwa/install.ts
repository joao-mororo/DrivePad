/** Chromium's install prompt event (not in the DOM typings). */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

export interface InstallState {
  /** Running as an installed app (own window / home-screen app). */
  installed: boolean
  /** The browser offered its native install prompt (Edge, Chrome, Android). */
  canPrompt: boolean
}

let deferred: BeforeInstallPromptEvent | null = null
let state: InstallState = { installed: false, canPrompt: false }
const listeners = new Set<() => void>()
const set = (patch: Partial<InstallState>) => {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

function isStandalone(): boolean {
  return (
    matchMedia('(display-mode: standalone)').matches ||
    matchMedia('(display-mode: window-controls-overlay)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true // iOS
  )
}

/**
 * Must run before the first render: Chromium fires `beforeinstallprompt`
 * early. The event is kept so the app's own menu can open the browser's
 * native prompt; no install UI is shown unless the browser supports it.
 */
export function captureInstallPrompt(): void {
  set({ installed: isStandalone() })
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault() // no mini-infobar over the editor; the menu offers it instead
    deferred = event as BeforeInstallPromptEvent
    set({ canPrompt: true })
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    set({ canPrompt: false, installed: true })
  })
  matchMedia('(display-mode: standalone)').addEventListener('change', () => set({ installed: isStandalone() }))
}

export const appInstall = {
  getState: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  /** Opens the browser's native install prompt (only when `canPrompt`). */
  async prompt(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const event = deferred
    if (!event) return 'unavailable'
    deferred = null // a prompt event can be used once
    set({ canPrompt: false })
    await event.prompt()
    const { outcome } = await event.userChoice
    return outcome
  },
}

export type InstallPlatform = 'ios' | 'android' | 'edge' | 'chrome' | 'firefox' | 'safari-mac' | 'other'

export function detectInstallPlatform(ua = navigator.userAgent, touchPoints = navigator.maxTouchPoints): InstallPlatform {
  const iPadOS = /Macintosh/.test(ua) && touchPoints > 1
  if (/iPhone|iPad|iPod/.test(ua) || iPadOS) return 'ios'
  if (/Android/.test(ua)) return 'android'
  if (/Edg\//.test(ua)) return 'edge'
  if (/Firefox\//.test(ua)) return 'firefox'
  if (/Chrome\//.test(ua)) return 'chrome'
  if (/Safari\//.test(ua) && /Macintosh/.test(ua)) return 'safari-mac'
  return 'other'
}
