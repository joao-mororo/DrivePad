import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareForReload } from './updateGuard'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('prepareForReload', () => {
  it('saves pending typing before allowing the reload', async () => {
    let unsaved = true
    const flush = vi.fn(async () => {
      unsaved = false
    })
    const result = await prepareForReload({
      flush,
      hasUnsavedChanges: () => unsaved,
      isSyncing: () => false,
      waitForSyncChange: () => new Promise(() => {}),
    })
    expect(result).toEqual({ ok: true })
    expect(flush).toHaveBeenCalled()
  })

  it('refuses to reload when the text could not be stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await prepareForReload({
      flush: () => Promise.reject(new Error('QuotaExceededError')),
      hasUnsavedChanges: () => true,
      isSyncing: () => false,
      waitForSyncChange: () => new Promise(() => {}),
    })
    expect(result).toEqual({ ok: false, reason: 'unsaved' })
  })

  it('waits for a running sync to finish', async () => {
    let syncing = true
    let notify!: () => void
    const done = prepareForReload({
      flush: async () => {},
      hasUnsavedChanges: () => false,
      isSyncing: () => syncing,
      waitForSyncChange: () => new Promise<void>((r) => (notify = r)),
    })
    let settled = false
    void done.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(settled).toBe(false)
    syncing = false
    notify()
    await vi.advanceTimersByTimeAsync(0)
    expect(await done).toEqual({ ok: true })
  })

  it('does not wait forever for a stuck sync (the queue survives the reload)', async () => {
    const done = prepareForReload({
      flush: async () => {},
      hasUnsavedChanges: () => false,
      isSyncing: () => true,
      waitForSyncChange: () => new Promise(() => {}),
      syncWaitMs: 5_000,
    })
    await vi.advanceTimersByTimeAsync(5_100)
    expect(await done).toEqual({ ok: true })
  })

  it('saves typing that happened while waiting for the sync', async () => {
    let syncing = true
    let unsaved = false
    let notify!: () => void
    const flush = vi.fn(async () => {
      unsaved = false
    })
    const done = prepareForReload({
      flush,
      hasUnsavedChanges: () => unsaved,
      isSyncing: () => syncing,
      waitForSyncChange: () => new Promise<void>((r) => (notify = r)),
    })
    await vi.advanceTimersByTimeAsync(0)
    unsaved = true // the user typed during the wait
    syncing = false
    notify()
    expect(await done).toEqual({ ok: true })
    expect(flush).toHaveBeenCalledTimes(2)
    expect(unsaved).toBe(false)
  })
})
