/// <reference lib="webworker" />
import { detectCapabilities, measure, transcode } from './imageCodecCore'
import type { CodecRequest, CodecResponse } from './imageCodec'

/** Redraws images away from the page, so that typing never waits for a large photo (imageCodec.ts). */
const scope = self as unknown as DedicatedWorkerGlobalScope

scope.onmessage = async ({ data }: MessageEvent<CodecRequest>) => {
  let response: CodecResponse
  try {
    const value = data.op === 'capabilities' ? await detectCapabilities() : data.op === 'measure' ? await measure(data.blob) : await transcode(data.blob, data.request)
    response = { id: data.id, ok: true, value }
  } catch (error) {
    response = { id: data.id, ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
  }
  scope.postMessage(response)
}
