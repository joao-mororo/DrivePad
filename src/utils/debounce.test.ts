import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { debounce } from './debounce'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('calls once with the latest arguments after the wait', () => {
  const fn = vi.fn()
  const d = debounce(fn, 100)
  d('a')
  d('b')
  vi.advanceTimersByTime(99)
  expect(fn).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(fn).toHaveBeenCalledExactlyOnceWith('b')
})

it('flush runs the pending call immediately and awaits it', async () => {
  let done = false
  const d = debounce(async () => {
    await Promise.resolve()
    done = true
  }, 100)
  d()
  expect(d.pending()).toBe(true)
  await d.flush()
  expect(done).toBe(true)
  expect(d.pending()).toBe(false)
})

it('flush without a pending call does nothing; cancel drops the call', async () => {
  const fn = vi.fn()
  const d = debounce(fn, 100)
  await d.flush()
  d('x')
  d.cancel()
  vi.advanceTimersByTime(200)
  expect(fn).not.toHaveBeenCalled()
})
