import { DRIVE_FILE_SCOPE } from './config.js'

/**
 * Scope rules (RFC 6749 §5.1 and §6): a token response MAY omit `scope` when
 * it is the same as requested; a refresh response without `scope` keeps the
 * scope originally granted. So an absent `scope` is never a rejection.
 *
 * `about.get` succeeding proves the token can use the Drive API, NOT that it
 * carries `drive.file` specifically: the scope decision is taken from these
 * rules only.
 */
export function parseScope(scope: unknown): string[] | null {
  if (typeof scope !== 'string') return null
  return [...new Set(scope.split(' ').filter(Boolean))]
}

/** Scopes granted by the first exchange: the response's, or the requested ones if omitted. */
export function grantedAtSignIn(responseScope: unknown, requested: readonly string[]): string[] {
  return parseScope(responseScope) ?? [...requested]
}

/** Scopes in effect after a refresh: the response's, or the ones stored at sign-in if omitted. */
export function grantedAfterRefresh(responseScope: unknown, stored: readonly string[]): string[] {
  return parseScope(responseScope) ?? [...stored]
}

export const hasDriveFile = (scopes: readonly string[]) => scopes.includes(DRIVE_FILE_SCOPE)
