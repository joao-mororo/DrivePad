export type DriveErrorKind = 'auth' | 'permission' | 'not-found' | 'rate-limit' | 'server' | 'network' | 'unknown'

/** Any failure talking to Drive, classified so callers can decide to retry, re-auth or give up. */
export class DriveApiError extends Error {
  readonly kind: DriveErrorKind
  readonly status: number
  readonly reason: string | null

  constructor(kind: DriveErrorKind, status: number, message: string, reason: string | null = null) {
    super(message)
    this.name = 'DriveApiError'
    this.kind = kind
    this.status = status
    this.reason = reason
  }

  get retryable(): boolean {
    return this.kind === 'network' || this.kind === 'rate-limit' || this.kind === 'server'
  }

  static fromResponse(status: number, reason: string | null, message: string): DriveApiError {
    if (status === 401) return new DriveApiError('auth', status, message, reason)
    if (status === 404) return new DriveApiError('not-found', status, message, reason)
    if (status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
      return new DriveApiError('rate-limit', status, message, reason)
    }
    if (status === 403) return new DriveApiError('permission', status, message, reason)
    if (status >= 500) return new DriveApiError('server', status, message, reason)
    return new DriveApiError('unknown', status, message, reason)
  }
}

/** Thrown when there is no valid access token and the user must authorize again. */
export class AuthRequiredError extends Error {
  constructor(message = 'Autorização do Google necessária.') {
    super(message)
    this.name = 'AuthRequiredError'
  }
}
