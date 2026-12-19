import { md5 } from '@/utils/md5'
import { sha256 } from '@/utils/sha256'

/**
 * Drive's HTTP interface in memory, to rehearse the page without a Google account. It shows that the test itself
 * works; about the real Drive it proves nothing, the delays included. Nor about what the browser lets the page read of
 * Drive's answers (`Location`, `Range`): these answers are made here, and every header can be read.
 */
export function rehearsalFetch({ answer = 5, byId = 0, inSearch = 120 } = {}): typeof fetch {
  interface Stored { id: string; version: number; createdAt: number; trashed: boolean; content: string; md5Checksum: string; parents: string[]; name: string; mimeType: string; appProperties?: Record<string, string>; revisions: { id: string; md5Checksum: string }[]; bytes?: Uint8Array; size?: string; sha256Checksum?: string }
  const files = new Map<string, Stored>()
  const reserved = new Set<string>()
  /** Resumable uploads of images, by address. */
  const uploads = new Map<string, { metadata: Partial<Stored>; bytes: Uint8Array; received: number; fileId?: string }>()
  let n = 0
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const refuse = (status: number, reason: string) => json({ error: { code: status, message: reason, errors: [{ reason }] } }, status)
  const newId = () => `rehearsal${String(++n).padStart(6, '0')}`
  const view = ({ createdAt, content: _content, revisions: _revisions, bytes: _bytes, ...f }: Stored) => ({ ...f, version: String(f.version), createdTime: new Date(createdAt).toISOString(), modifiedTime: new Date().toISOString(), explicitlyTrashed: f.trashed })
  const put = (file: Stored, content: string) => {
    Object.assign(file, { content, md5Checksum: md5(content), version: file.version + 1 })
    file.revisions.push({ id: `rev${++n}`, md5Checksum: file.md5Checksum })
  }

  /** An ID given to a new file: 409 if in use, 400 if never given. */
  const refusedId = (id: string | undefined) => (id && files.has(id) ? refuse(409, 'fileIdInUse') : id && !reserved.has(id) ? refuse(400, 'invalid') : null)

  async function resumable(url: URL, method: string, body: string, bytes: Uint8Array | null, headers: Headers): Promise<Response> {
    if (method === 'POST') {
      const metadata = JSON.parse(body) as Partial<Stored>
      const refused = refusedId(metadata.id)
      if (refused) return refused
      const address = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=rehearsal${++n}`
      uploads.set(address, { metadata, bytes: new Uint8Array(Number(headers.get('X-Upload-Content-Length'))), received: 0 })
      return new Response(null, { status: 200, headers: { Location: address } })
    }
    const upload = uploads.get(url.href)
    if (!upload) return refuse(404, 'notFound')
    const answer = () =>
      upload.fileId
        ? json(view(files.get(upload.fileId)!))
        : new Response(null, { status: 308, headers: upload.received ? { Range: `bytes=0-${upload.received - 1}` } : {} })
    const [, start] = /^bytes (\d+)-\d+\/\d+$/.exec(headers.get('Content-Range') ?? '') ?? []
    if (start === undefined || !bytes || upload.fileId || Number(start) !== upload.received) return answer()
    if (upload.received + bytes.length === upload.bytes.length) {
      const refused = refusedId(upload.metadata.id)
      if (refused) return refused
    }
    upload.bytes.set(bytes, upload.received)
    upload.received += bytes.length
    if (upload.received === upload.bytes.length) {
      const file: Stored = { version: 1, createdAt: Date.now(), trashed: false, content: '', md5Checksum: '', parents: [], name: '', mimeType: '', revisions: [], ...upload.metadata, id: upload.metadata.id ?? newId() }
      Object.assign(file, { bytes: upload.bytes, size: String(upload.bytes.length), sha256Checksum: await sha256(new Uint8Array(upload.bytes)) })
      files.set(file.id, file)
      upload.fileId = file.id
    }
    return answer()
  }

  async function apply(url: URL, method: string, body: string, bytes: Uint8Array | null, headers: Headers): Promise<Response> {
    if (url.searchParams.get('uploadType') === 'resumable') return resumable(url, method, body, bytes, headers)
    const [, id, rest] = /\/files\/([^/]+)(\/.*)?$/.exec(url.pathname) ?? []
    const age = (f: Stored) => Date.now() - f.createdAt
    if (id === 'generateIds') {
      const ids = Array.from({ length: Number(url.searchParams.get('count')) }, newId)
      ids.forEach((i) => reserved.add(i))
      return json({ ids })
    }
    const parts = /\{.*\}/.exec(body)
    const isMultipart = url.searchParams.get('uploadType') === 'multipart'
    const content = isMultipart ? body.split('\r\n\r\n')[2].replace(/\r\n--[^\r\n]*--$/, '') : url.searchParams.get('uploadType') === 'media' ? body : null
    const metadata = content !== null && !isMultipart ? {} : (JSON.parse(parts?.[0] ?? '{}') as Partial<Stored>)
    if (method === 'POST') {
      if (metadata.id && files.has(metadata.id)) return refuse(409, 'fileIdInUse')
      if (metadata.id && !reserved.has(metadata.id)) return refuse(400, 'invalid')
      const file: Stored = { id: newId(), version: 0, createdAt: Date.now(), trashed: false, content: '', md5Checksum: '', parents: [], name: '', mimeType: '', revisions: [], ...metadata }
      put(file, content ?? '')
      files.set(file.id, file)
      return json(view(file))
    }
    if (!id) {
      const q = url.searchParams.get('q') ?? ''
      const note = /value='([^']+)'/.exec(q)?.[1]
      const found = [...files.values()].filter((f) => age(f) > inSearch && f.parents.some((p) => q.includes(`'${p}' in parents`)) && (!note || f.appProperties?.drivepadNoteId === note))
      return json({ files: found.map(view) })
    }
    const file = files.get(id)
    if (!file || (method === 'GET' && age(file) < byId)) return refuse(404, 'notFound')
    if (method !== 'GET') {
      Object.assign(file, metadata)
      if (content === null) file.version++
      else put(file, content)
      return json(view(file))
    }
    if (rest === '/revisions') return json({ revisions: file.revisions })
    if (rest) return refuse(403, 'downloadRestrictedForRevision')
    if (url.searchParams.get('alt') === 'media') return new Response(file.bytes ? new Uint8Array(file.bytes) : file.content)
    return json(view(file))
  }

  return async (input, init = {}) => {
    const bytes = init.body instanceof Blob ? new Uint8Array(await init.body.arrayBuffer()) : null
    const body = typeof init.body === 'string' ? init.body : bytes ? new TextDecoder().decode(bytes) : ''
    const headers = new Headers(init.headers)
    const isWrite = init.method && init.method !== 'GET'
    // A write is applied at some moment after it was sent, whether or not anyone is still waiting for the answer.
    const answered = new Promise<Response>((resolve) => setTimeout(() => resolve(apply(new URL(String(input)), init.method ?? 'GET', body, bytes, headers)), isWrite ? answer + Math.random() * 60 : answer))
    const gaveUp = new Promise<never>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
    return Promise.race([answered, gaveUp])
  }
}
