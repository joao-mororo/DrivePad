import { md5 } from '@/utils/md5'

/**
 * Drive's HTTP interface in memory, to rehearse the page without a Google account. It shows that the test itself
 * works; about the real Drive it proves nothing, the delays included.
 */
export function rehearsalFetch({ answer = 5, byId = 0, inSearch = 120 } = {}): typeof fetch {
  interface Stored { id: string; version: number; createdAt: number; trashed: boolean; content: string; md5Checksum: string; parents: string[]; name: string; mimeType: string; appProperties?: Record<string, string>; revisions: { id: string; md5Checksum: string }[] }
  const files = new Map<string, Stored>()
  const reserved = new Set<string>()
  let n = 0
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const refuse = (status: number, reason: string) => json({ error: { code: status, message: reason, errors: [{ reason }] } }, status)
  const newId = () => `rehearsal${String(++n).padStart(6, '0')}`
  const view = ({ createdAt, content: _content, revisions: _revisions, ...f }: Stored) => ({ ...f, version: String(f.version), createdTime: new Date(createdAt).toISOString(), modifiedTime: new Date().toISOString(), explicitlyTrashed: f.trashed })
  const put = (file: Stored, content: string) => {
    Object.assign(file, { content, md5Checksum: md5(content), version: file.version + 1 })
    file.revisions.push({ id: `rev${++n}`, md5Checksum: file.md5Checksum })
  }

  async function apply(url: URL, method: string, body: string): Promise<Response> {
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
    return url.searchParams.get('alt') === 'media' ? new Response(file.content) : json(view(file))
  }

  return async (input, init = {}) => {
    const body = typeof init.body === 'string' ? init.body : init.body ? await (init.body as Blob).text() : ''
    const isWrite = init.method && init.method !== 'GET'
    // A write is applied at some moment after it was sent, whether or not anyone is still waiting for the answer.
    const answered = new Promise<Response>((resolve) => setTimeout(() => resolve(apply(new URL(String(input)), init.method ?? 'GET', body)), isWrite ? answer + Math.random() * 60 : answer))
    const gaveUp = new Promise<never>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
    return Promise.race([answered, gaveUp])
  }
}
