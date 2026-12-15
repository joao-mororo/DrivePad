import type { AuthLossReason } from './driveErrors'

/**
 * Temporary diagnostics for "Reautorização necessária" (why the app lost its
 * Google token). Records only timings and page-lifecycle facts: never tokens,
 * e-mails, account IDs or note content. Kept in sessionStorage so the reason
 * survives a reload or a tab discard (the console does not).
 *
 * Read it from the console with `drivepadAuthDiagnostics()`.
 */

/** `expiry-check`: noticed by the session monitor at the moment the token ran out. */
export type NeedsAuthSource = 'startup' | 'sync' | 'folder-setup' | 'expiry-check'

/** The best guess, from the facts below, of why the token was lost. */
export type NeedsAuthVerdict =
  /** The page was reloaded (F5, update applied, PWA restarted with the session kept). */
  | 'page-reload'
  /** The browser discarded the tab to save memory and reloaded it. */
  | 'tab-discarded'
  /** The previous page ended without `pagehide` (killed by the OS, crash, discard). */
  | 'page-killed'
  /** No previous page in this tab: new tab/window, or the session was not kept. */
  | 'new-session'
  | 'token-expired'
  | 'token-rejected-by-google'
  | 'scope-insufficient'
  /** Background work found no token although the account looked connected (unexpected). */
  | 'no-token-in-page'

export interface TokenTiming {
  /** When the token was obtained (epoch ms). */
  obtainedAt: number
  /** Lifetime Google gave, in seconds (`expires_in`). */
  expiresInSec: number
}

export interface PreviousPageInfo {
  /** The previous page in this tab saw `pagehide` (normal unload or reload). */
  endedCleanly: boolean
  /** Seconds between the previous page's last sign of life and this page's start. */
  gapSec: number
  /** The previous page held a token that was still valid when it ended. */
  hadValidToken: boolean
  /** Seconds the previous page's token still had left when it ended (negative: already expired). */
  tokenRemainingAtEndSec: number | null
}

export interface AuthRejection {
  at: number
  httpStatus: number
  /** Google's error reason (e.g. `authError`); never the message or the token. */
  apiReason: string | null
  cause: AuthLossReason
}

export interface NeedsAuthEntry {
  at: string
  source: NeedsAuthSource
  reason: AuthLossReason
  verdict: NeedsAuthVerdict
  tokenAgeSec: number | null
  tokenExpiresInSec: number | null
  tokenRemainingSec: number | null
  httpStatus: number | null
  apiReason: string | null
  visibility: string | null
  navigationType: string | null
  wasDiscarded: boolean | null
  online: boolean | null
  /** Seconds since this page started. */
  pageAgeSec: number
  previousPage: PreviousPageInfo | null
}

interface PageRecord {
  startedAt: number
  lastSeenAt: number
  endedAt: number | null
  tokenExpiresAt: number | null
}

export interface DiagnosticsEnv {
  storage: Pick<Storage, 'getItem' | 'setItem'> | null
  now(): number
  visibility(): string | null
  navigationType(): string | null
  wasDiscarded(): boolean | null
  online(): boolean | null
  log(message: string, entry: NeedsAuthEntry): void
  /** Registers page-lifecycle listeners (visibilitychange, pagehide, freeze). */
  onLifecycle?(handlers: { hidden(): void; pagehide(): void; resumed(): void }): void
}

const PAGE_KEY = 'drivepad:diag:page'
const LOG_KEY = 'drivepad:diag:auth'
const MAX_ENTRIES = 30
/** A rejection reported by the Drive client is attached to the needs-auth entry that follows it. */
const REJECTION_WINDOW_MS = 5 * 60_000

export function createAuthDiagnostics(env: DiagnosticsEnv) {
  const read = <T>(key: string): T | null => {
    try {
      const raw = env.storage?.getItem(key)
      return raw ? (JSON.parse(raw) as T) : null
    } catch {
      return null
    }
  }
  const write = (key: string, value: unknown) => {
    try {
      env.storage?.setItem(key, JSON.stringify(value))
    } catch {
      // Storage full or disabled: diagnostics are best effort.
    }
  }

  const startedAt = env.now()
  const previous = read<PageRecord>(PAGE_KEY)
  const previousPage: PreviousPageInfo | null = previous
    ? (() => {
        const end = previous.endedAt ?? previous.lastSeenAt
        const remaining = previous.tokenExpiresAt === null ? null : Math.round((previous.tokenExpiresAt - end) / 1000)
        return {
          endedCleanly: previous.endedAt !== null,
          gapSec: Math.max(0, Math.round((startedAt - end) / 1000)),
          hadValidToken: remaining !== null && remaining > 0,
          tokenRemainingAtEndSec: remaining,
        }
      })()
    : null

  const page: PageRecord = { startedAt, lastSeenAt: startedAt, endedAt: null, tokenExpiresAt: null }
  const savePage = () => write(PAGE_KEY, page)
  savePage()

  env.onLifecycle?.({
    hidden() {
      page.lastSeenAt = env.now()
      savePage()
    },
    pagehide() {
      page.lastSeenAt = page.endedAt = env.now()
      savePage()
    },
    /** Restored from the back/forward cache: the same page (and its token) lives on. */
    resumed() {
      page.lastSeenAt = env.now()
      page.endedAt = null
      savePage()
    },
  })

  let token: TokenTiming | null = null
  let lastRejection: AuthRejection | null = null

  function verdictFor(source: NeedsAuthSource, reason: AuthLossReason): NeedsAuthVerdict {
    if (reason === 'expired') return 'token-expired'
    if (reason === 'rejected') return 'token-rejected-by-google'
    if (reason === 'scope') return 'scope-insufficient'
    if (source !== 'startup') return 'no-token-in-page'
    if (env.wasDiscarded()) return 'tab-discarded'
    if (!previousPage) return 'new-session'
    return previousPage.endedCleanly ? 'page-reload' : 'page-killed'
  }

  return {
    /** A token was obtained (only its timing is kept). */
    tokenIssued(timing: TokenTiming) {
      token = timing
      page.tokenExpiresAt = timing.obtainedAt + timing.expiresInSec * 1000
      page.lastSeenAt = env.now()
      savePage()
    },

    /** The token was dropped (sign-out, disconnect from another tab, rejection). */
    tokenCleared() {
      page.tokenExpiresAt = null
      savePage()
    },

    /** Google refused a request; attached to the needs-auth entry that follows. */
    authRejected(rejection: Omit<AuthRejection, 'at'>) {
      lastRejection = { ...rejection, at: env.now() }
    },

    /** Called on every transition to `needs-auth`. */
    recordNeedsAuth(source: NeedsAuthSource, reason: AuthLossReason): NeedsAuthEntry {
      const now = env.now()
      const rejection = lastRejection && now - lastRejection.at <= REJECTION_WINDOW_MS ? lastRejection : null
      lastRejection = null
      const entry: NeedsAuthEntry = {
        at: new Date(now).toISOString(),
        source,
        reason,
        verdict: verdictFor(source, reason),
        tokenAgeSec: token ? Math.round((now - token.obtainedAt) / 1000) : null,
        tokenExpiresInSec: token?.expiresInSec ?? null,
        tokenRemainingSec: token ? Math.round((token.obtainedAt + token.expiresInSec * 1000 - now) / 1000) : null,
        httpStatus: rejection?.httpStatus ?? null,
        apiReason: rejection?.apiReason ?? null,
        visibility: env.visibility(),
        navigationType: env.navigationType(),
        wasDiscarded: env.wasDiscarded(),
        online: env.online(),
        pageAgeSec: Math.round((now - startedAt) / 1000),
        previousPage,
      }
      write(LOG_KEY, [...(read<NeedsAuthEntry[]>(LOG_KEY) ?? []), entry].slice(-MAX_ENTRIES))
      env.log('[DrivePad] Autorização perdida', entry)
      return entry
    },

    /** Entries recorded in this tab (survive reloads and discards; gone when the tab closes). */
    entries: (): NeedsAuthEntry[] => read<NeedsAuthEntry[]>(LOG_KEY) ?? [],
  }
}

export type AuthDiagnostics = ReturnType<typeof createAuthDiagnostics>

/** Diagnostics wired to the real browser (no-op storage outside one). */
export function createBrowserAuthDiagnostics(): AuthDiagnostics {
  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined'
  let storage: Storage | null = null
  try {
    storage = hasWindow ? window.sessionStorage : null
  } catch {
    storage = null // blocked by privacy settings
  }
  const diagnostics = createAuthDiagnostics({
    storage,
    now: Date.now,
    visibility: () => (hasWindow ? document.visibilityState : null),
    navigationType: () => {
      if (typeof performance === 'undefined') return null
      const [nav] = performance.getEntriesByType?.('navigation') ?? []
      return (nav as PerformanceNavigationTiming | undefined)?.type ?? null
    },
    wasDiscarded: () => (hasWindow ? ((document as Document & { wasDiscarded?: boolean }).wasDiscarded ?? null) : null),
    online: () => (typeof navigator !== 'undefined' ? navigator.onLine : null),
    log: (message, entry) => console.warn(message, entry),
    onLifecycle: hasWindow
      ? ({ hidden, pagehide, resumed }) => {
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') hidden()
          })
          document.addEventListener('freeze', hidden)
          window.addEventListener('pagehide', pagehide)
          window.addEventListener('pageshow', (event) => {
            if (event.persisted) resumed()
          })
        }
      : undefined,
  })
  if (hasWindow) {
    ;(window as Window & { drivepadAuthDiagnostics?: () => NeedsAuthEntry[] }).drivepadAuthDiagnostics = diagnostics.entries
  }
  return diagnostics
}
