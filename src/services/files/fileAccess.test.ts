import { describe, expect, it, vi } from 'vitest'
import { browserFileAccess, FILE_TIMEOUT_MS, listenForLaunchedFiles, receiveLaunchedFiles, type FileSource } from './fileAccess'

const fileHandle = (name: string, readable = true) =>
  ({ kind: 'file', name, getFile: async () => (readable ? new File(['x'], name) : Promise.reject(new DOMException('gone', 'NotFoundError'))) }) as unknown as FileSystemFileHandle
const folderHandle = (name: string) => ({ kind: 'directory', name }) as unknown as FileSystemHandle

function fakeQueue() {
  let consumer: ((params: LaunchParams) => void) | null = null
  return {
    queue: { setConsumer: (c: (params: LaunchParams) => void) => void (consumer = c) },
    launch: (...files: FileSystemHandle[]) => consumer!({ files }),
  }
}

describe('handles that never answer', () => {
  it('are given up on in time instead of stopping the app (seen with handles read back in automated Chromium)', async () => {
    vi.useFakeTimers()
    try {
      const never = new Promise<never>(() => {})
      const kept = { kind: 'file', name: 'a.md', isSameEntry: () => never, getFile: () => never, queryPermission: () => never } as unknown as FileSystemFileHandle
      const fresh = { kind: 'file', name: 'a.md', isSameEntry: () => never } as unknown as FileSystemFileHandle
      const outcomes = Promise.allSettled([browserFileAccess.sameEntry(fresh, kept), browserFileAccess.read(kept), browserFileAccess.canWrite(kept, false)])
      await vi.advanceTimersByTimeAsync(FILE_TIMEOUT_MS)
      expect((await outcomes).map((o) => (o.status === 'rejected' ? (o.reason as DOMException).name : o.value))).toEqual(['TimeoutError', 'TimeoutError', 'TimeoutError'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('files the system opens with the app', () => {
  it('are kept until the app takes them, then given as they come; folders and empty launches are not files', async () => {
    const { queue, launch } = fakeQueue()
    listenForLaunchedFiles(queue)
    launch(fileHandle('a.md'), folderHandle('pasta'))
    launch() // the app opened by itself
    launch(fileHandle('b.txt'), fileHandle('sumiu.json', false))
    const got: FileSource[][] = []
    const stop = receiveLaunchedFiles((sources) => void sources.then((s) => got.push(s)))
    await vi.waitFor(() => expect(got).toHaveLength(2))
    expect(got.map((s) => s.map((f) => [f.name, f.file?.name ?? null]))).toEqual([
      [['a.md', 'a.md']],
      [['b.txt', 'b.txt'], ['sumiu.json', null]], // gone meanwhile: told as unreadable by whoever opens it
    ])
    launch(fileHandle('c.css'))
    await vi.waitFor(() => expect(got).toHaveLength(3))
    stop()
    // With nobody to take them, they wait again.
    launch(fileHandle('d.csv'))
    const later: string[] = []
    receiveLaunchedFiles((sources) => void sources.then((s) => later.push(...s.map((f) => f.name))))
    await vi.waitFor(() => expect(later).toEqual(['d.csv']))
  })
})
