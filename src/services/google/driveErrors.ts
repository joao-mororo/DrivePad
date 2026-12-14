export type DriveErrorKind =
  | 'auth'
  /** The token is valid but lacks the Drive scope (grant changed): needs new consent. */
  | 'scope'
  | 'permission'
  | 'not-found'
  | 'rate-limit'
  /** The user's Drive storage is full. Nothing is lost; retried later. */
  | 'storage-quota'
  | 'server'
  | 'network'
  | 'unknown'

/**
 * Why the app has no usable token. A 401 is never assumed to be a revocation:
 * - `no-token`: this page never obtained one (startup, reload, other tab).
 * - `expired`: past the lifetime Google gave (`expires_in`), by the local clock.
 * - `rejected`: Google refused a token that was still within its lifetime
 *   (revoked grant, password change, or Google ended it early).
 * - `scope`: the token no longer carries the Drive scope.
 */
export type AuthLossReason = 'no-token' | 'expired' | 'rejected' | 'scope'

/** Google's `errors[].reason` values that mean "slow down / try later" (quotas and rate limits). */
const RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
  'quotaExceeded',
  'sharingRateLimitExceeded',
])

/** Any failure talking to Drive, classified so callers can decide to retry, re-auth or give up. */
export class DriveApiError extends Error {
  readonly kind: DriveErrorKind
  readonly status: number
  /** Google's error reason (e.g. `authError`, `storageQuotaExceeded`). Never contains credentials. */
  readonly reason: string | null
  /** For `auth`/`scope` errors: what happened to the token, decided with the local token state. */
  readonly authCause: AuthLossReason | null

  constructor(
    kind: DriveErrorKind,
    status: number,
    message: string,
    reason: string | null = null,
    authCause: AuthLossReason | null = null,
  ) {
    super(message)
    this.name = 'DriveApiError'
    this.kind = kind
    this.status = status
    this.reason = reason
    this.authCause = authCause
  }

  get retryable(): boolean {
    return this.kind === 'network' || this.kind === 'rate-limit' || this.kind === 'server' || this.kind === 'storage-quota'
  }

  /** Same error, with the token cause decided by the auth layer. */
  withAuthCause(cause: AuthLossReason): DriveApiError {
    return new DriveApiError(this.kind, this.status, this.message, this.reason, cause)
  }

  /**
   * @param detailReasons `error.details[].reason` of Google's error body
   *   (e.g. `ACCESS_TOKEN_SCOPE_INSUFFICIENT`).
   */
  static fromResponse(status: number, reason: string | null, message: string, detailReasons: readonly string[] = []): DriveApiError {
    if (status === 401) return new DriveApiError('auth', status, message, reason)
    if (status === 404) return new DriveApiError('not-found', status, message, reason)
    if (status === 429 || (reason !== null && RATE_LIMIT_REASONS.has(reason))) {
      return new DriveApiError('rate-limit', status, message, reason)
    }
    if (status === 403) {
      if (reason === 'storageQuotaExceeded') return new DriveApiError('storage-quota', status, message, reason)
      // `insufficientPermissions` is also used for file-level denials: only a scope problem when Google says so.
      const scope =
        detailReasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') ||
        (reason === 'insufficientPermissions' && /scope/i.test(message))
      if (scope) return new DriveApiError('scope', status, message, reason)
      return new DriveApiError('permission', status, message, reason)
    }
    if (status === 408 || status >= 500) return new DriveApiError('server', status, message, reason)
    return new DriveApiError('unknown', status, message, reason)
  }
}

/** Thrown when there is no valid access token and the user must authorize again. */
export class AuthRequiredError extends Error {
  readonly reason: AuthLossReason

  constructor(reason: AuthLossReason = 'no-token', message = 'Autorização do Google necessária.') {
    super(message)
    this.name = 'AuthRequiredError'
    this.reason = reason
  }
}

/**
 * If `error` (or an error it wraps) means the token is unusable, why; otherwise
 * null. Network, quota and server failures are never an authorization loss.
 */
export function authLossOf(error: unknown): AuthLossReason | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth++) {
    if (current instanceof AuthRequiredError) return current.reason
    if (current instanceof DriveApiError) {
      if (current.kind === 'scope') return 'scope'
      if (current.kind === 'auth') return current.authCause ?? 'rejected'
      return null
    }
  }
  return null
}
