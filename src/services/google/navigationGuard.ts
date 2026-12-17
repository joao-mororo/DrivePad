/**
 * Server sign-in leaves the page (to Google and back). Before that, whatever
 * is typed must be stored: the UI registers how (the same preparation as an
 * app update, see services/pwa/updateGuard.ts).
 */
let guard: (() => Promise<boolean>) | null = null

export function setBeforeAuthNavigation(prepare: (() => Promise<boolean>) | null): void {
  guard = prepare
}

/** True when it is safe to leave the page. */
export async function runBeforeAuthNavigation(): Promise<boolean> {
  try {
    return guard ? await guard() : true
  } catch {
    return false
  }
}
