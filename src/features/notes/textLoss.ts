/** Whether every line of `lines` is in `others`, in the same order. */
function isSubsequence(lines: readonly string[], others: readonly string[]): boolean {
  let at = 0
  for (const line of others) if (at < lines.length && line === lines[at]) at++
  return at === lines.length
}

/**
 * Whether `after` still has everything that `before` had: lines were only added, or a single
 * stretch was inserted anywhere. When in doubt the answer is no.
 */
export function keepsAllText(before: string, after: string): boolean {
  if (after.length < before.length) return false
  let start = 0
  while (start < before.length && before[start] === after[start]) start++
  if (after.endsWith(before.slice(start))) return true
  return isSubsequence(before.split('\n'), after.split('\n'))
}
