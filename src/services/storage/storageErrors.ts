/**
 * Whether the browser refused to store something for lack of space. Dexie may
 * report the transaction that failed (`AbortError`) with the reason inside.
 */
export function isQuotaError(error: unknown): boolean {
  const seen = new Set<unknown>()
  for (let e = error; typeof e === 'object' && e !== null && !seen.has(e); ) {
    seen.add(e)
    const { name, inner, cause } = e as { name?: unknown; inner?: unknown; cause?: unknown }
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') return true
    e = inner ?? cause
  }
  return false
}
