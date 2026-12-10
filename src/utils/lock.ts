export type WithLock = <T>(name: string, fn: () => Promise<T>) => Promise<T>

/** An independent in-process lock namespace (one per simulated device in tests). */
export function createMemoryLock(): WithLock {
  const chains = new Map<string, Promise<unknown>>()
  return (name, fn) => {
    const previous = chains.get(name) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const settled = run.catch(() => undefined)
    chains.set(name, settled)
    void settled.then(() => {
      if (chains.get(name) === settled) chains.delete(name)
    })
    return run
  }
}

/** In-process exclusive lock (fallback, and for tests). */
export const memoryLock: WithLock = createMemoryLock()

/**
 * Exclusive lock shared by every tab of this origin (Web Locks API), so two
 * tabs can never run the same critical section at once. Falls back to an
 * in-process lock where the API is missing.
 */
export const originLock: WithLock = (name, fn) => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (!locks) return memoryLock(name, fn)
  return locks.request(name, { mode: 'exclusive' }, fn) as Promise<Awaited<ReturnType<typeof fn>>>
}
