export interface Debounced<A extends unknown[]> {
  (...args: A): void
  /** Runs the pending call immediately, if any, and returns its result. */
  flush(): Promise<void>
  /** Drops the pending call. */
  cancel(): void
  pending(): boolean
}

/**
 * Trailing debounce whose pending call can be flushed (e.g. before the page is
 * hidden or another note is opened). `fn` may be async; flush awaits it.
 */
export function debounce<A extends unknown[]>(
  fn: (...args: A) => void | Promise<void>,
  wait: number,
): Debounced<A> {
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastArgs: A | null = null

  const run = async () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    const args = lastArgs
    lastArgs = null
    if (args) await fn(...args)
  }

  const debounced = ((...args: A) => {
    lastArgs = args
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => void run(), wait)
  }) as Debounced<A>

  debounced.flush = run
  debounced.cancel = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    lastArgs = null
  }
  debounced.pending = () => lastArgs !== null
  return debounced
}
