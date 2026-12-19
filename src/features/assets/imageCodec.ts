import * as core from './imageCodecCore'
import { IMAGE_OPTIMIZATION, type CodecCapabilities, type ImageCodec, type TranscodeRequest } from './imageOptimization'

/**
 * The browser's codec, in a Web Worker when the browser has `OffscreenCanvas` (Chrome, Edge, Firefox 105+,
 * Safari 16.4+), on the page otherwise. The worker is started for the first image and stopped once idle, so it
 * holds no memory between insertions. A worker that does not answer in time, or dies (out of memory), is stopped:
 * the images it had are kept as they were (imageOptimization.ts).
 */

export type CodecRequest =
  | { id: number; op: 'capabilities' }
  | { id: number; op: 'transcode'; blob: Blob; request: TranscodeRequest }
  | { id: number; op: 'measure'; blob: Blob }
export type CodecResponse = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string }

const IDLE_MS = 15_000

const onPage: ImageCodec = {
  capabilities: core.detectCapabilities,
  transcode: core.transcode,
  measure: core.measure,
}

function workerCodec(timeoutMs: number): ImageCodec {
  let worker: Worker | null = null
  let nextId = 0
  let idle: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()

  const stop = (reason: string) => {
    worker?.terminate()
    worker = null
    for (const [id, call] of pending) {
      clearTimeout(call.timer)
      call.reject(new Error(reason))
      pending.delete(id)
    }
  }
  const start = () => {
    const created = new Worker(new URL('./imageCodec.worker.ts', import.meta.url), { type: 'module' })
    created.onmessage = ({ data }: MessageEvent<CodecResponse>) => {
      const call = pending.get(data.id)
      if (!call) return
      pending.delete(data.id)
      clearTimeout(call.timer)
      if (data.ok) call.resolve(data.value)
      else call.reject(new Error(data.error))
      if (pending.size === 0) idle = setTimeout(() => pending.size === 0 && stop('idle'), IDLE_MS)
    }
    created.onerror = (event) => {
      event.preventDefault()
      stop(`worker failed: ${event.message || 'no message'}`)
    }
    created.onmessageerror = () => stop('worker message could not be read')
    return created
  }
  type Message = CodecRequest extends infer R ? (R extends CodecRequest ? Omit<R, 'id'> : never) : never
  const call = <T>(message: Message): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      clearTimeout(idle)
      worker ??= start()
      const id = ++nextId
      const timer = setTimeout(() => stop('worker timed out'), timeoutMs)
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      worker.postMessage({ ...message, id })
    })

  return {
    capabilities: () => call<CodecCapabilities>({ op: 'capabilities' }),
    transcode: (blob, request) => call({ op: 'transcode', blob, request }),
    measure: (blob) => call({ op: 'measure', blob }),
  }
}

/** Picks where images are redrawn, once. A worker that cannot even start: on the page. */
export function createBrowserCodec(timeoutMs: number = IMAGE_OPTIMIZATION.timeoutMs): ImageCodec {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return onPage
  const inWorker = workerCodec(timeoutMs)
  let chosen: Promise<{ codec: ImageCodec; caps: CodecCapabilities }> | null = null
  const choose = () =>
    (chosen ??= inWorker.capabilities().then(
      (caps) => ({ codec: inWorker, caps }),
      async (error) => {
        console.warn('Images are optimized on the page: the worker could not start', error)
        return { codec: onPage, caps: await onPage.capabilities() }
      },
    ))
  return {
    capabilities: async () => (await choose()).caps,
    transcode: async (blob, request) => (await choose()).codec.transcode(blob, request),
    measure: async (blob) => (await choose()).codec.measure(blob),
  }
}
