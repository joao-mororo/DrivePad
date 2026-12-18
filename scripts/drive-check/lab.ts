import { createDriveClient, DRIVE_API, FOLDER_MIME_TYPE, APP_FOLDER_MARKER, type DriveApi } from '@/services/google/driveClient'
import type { FakeDrive } from '@/test/fakeDrive'
import { createDevice } from '@/test/syncHarness'
import type { DriveFile } from '@/types/google'

export const UPLOAD = 'https://www.googleapis.com/upload/drive'
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * What to do with the next creation or update of a note file.
 * - `drop`: let it finish, then throw its answer away.
 * - `cut`: give up after some time, as the app does, wherever the request is by then.
 * - `before`: run something else first (another device writing after this one checked the file), then send it.
 */
export type Fault = { kind: 'drop' } | { kind: 'cut'; ms: number } | { kind: 'before'; run: () => Promise<unknown> }

/**
 * The only way this page talks to Drive. It can write only inside a folder of its own: creations must have one of
 * its folders as the parent, and changes must be to files it created. Nothing is ever deleted forever.
 */
export function createLab(getAccessToken: () => Promise<string>, fetchImpl: typeof fetch) {
  const mine = new Set<string>()
  let root: string | null = null

  async function guarded(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const fileId = /\/files\/([^/?]+)/.exec(url.pathname)?.[1]
    if (method !== 'GET') {
      if (method === 'POST' && url.pathname.endsWith('/files')) {
        const text = typeof init.body === 'string' ? init.body : await (init.body as Blob).text()
        const { id, parents } = JSON.parse(/\{.*\}/.exec(text)![0]) as { id?: string; parents?: string[] }
        if (root !== null && !(parents?.length === 1 && mine.has(parents[0]))) throw new Error('refused: creation outside the test folder')
        // Before the answer: it may never come.
        if (id) mine.add(id)
      } else if (!((method === 'PATCH' || method === 'PUT') && fileId && mine.has(fileId))) throw new Error(`refused: ${method} on something this page did not create`)
      const target = url.searchParams.get('addParents')
      if (target && !mine.has(target)) throw new Error('refused: move out of the test folder')
    }
    return fetchImpl(input, init)
  }

  /** A request with no interpretation, to see exactly what Drive answers. */
  async function raw(url: string, init: RequestInit = {}) {
    const response = await guarded(url, { ...init, headers: { Authorization: `Bearer ${await getAccessToken()}`, ...init.headers } })
    const text = await response.text()
    return { status: response.status, etag: response.headers.get('etag'), text }
  }

  async function folder(name: string): Promise<string> {
    const body = JSON.stringify({ name, mimeType: FOLDER_MIME_TYPE, appProperties: { drivepad: 'lab' }, ...(root ? { parents: [root] } : {}) })
    const answer = await raw(`${DRIVE_API}/files?fields=id`, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })
    if (answer.status !== 200) throw new Error(`folder: ${answer.status}`)
    const { id } = JSON.parse(answer.text) as { id: string }
    mine.add(id)
    root ??= id
    // Not what is being tested: the rest needs it to be there.
    for (let i = 0; i < 40; i++) {
      if ((await raw(`${DRIVE_API}/files/${id}?fields=id`)).status === 200) return id
      await pause(250)
    }
    throw new Error('folder: not visible after 10 s')
  }

  /** The app's own Drive client, with faults on demand. */
  function client() {
    const faults: Fault[] = []
    const api = createDriveClient({
      getAccessToken,
      fetch: async (input, init = {}) => {
        const isUpload = String(input).startsWith(UPLOAD)
        const fault = isUpload ? faults.shift() : undefined
        if (fault?.kind === 'cut') return guarded(input, { ...init, signal: AbortSignal.timeout(fault.ms) })
        if (fault?.kind === 'before') await fault.run()
        const response = await guarded(input, init)
        if (fault?.kind === 'drop') {
          await response.arrayBuffer()
          throw new TypeError('answer dropped by the test')
        }
        return response
      },
    })
    return { api, fail: (fault: Fault) => void faults.push(fault) }
  }

  /**
   * A device with the app's real sync engine, database and queue, that takes a test folder for the DrivePad one.
   * The marker is added to the answers only: in Drive the folder has another, which the app does not recognize.
   */
  async function device(folderId: string) {
    const { api, fail } = client()
    const asAppFolder = (file: DriveFile | null) =>
      file?.id === folderId ? { ...file, appProperties: { [APP_FOLDER_MARKER.key]: APP_FOLDER_MARKER.value } } : file
    const no = () => Promise.reject(new Error('refused: not part of this test'))
    const confined: DriveApi = {
      ...api,
      getFile: async (id) => asAppFolder(await api.getFile(id)),
      findAppFolders: async () => [asAppFolder(await api.getFile(folderId))!],
      listSubfolders: async () => [],
      findSubfolders: async () => [],
      createAppFolder: no,
      createSubfolder: no,
      releaseFolder: no,
      retireAppFolder: no,
    }
    const user = { permissionId: 'lab', emailAddress: 'lab@example.com', displayName: 'Lab' }
    const d = await createDevice({ client: () => confined } as unknown as FakeDrive, user)
    return Object.assign(d, {
      fail,
      async retry() {
        await d.expireBackoff()
        return d.sync()
      },
      /** Syncs until nothing is left to send. Returns how many runs it took. */
      async settle(max = 8) {
        for (let run = 1; run <= max; run++) {
          const { status } = await this.retry()
          if (status === 'ok' && (await d.queue()).length === 0) return run
          await pause(700)
        }
        return null
      },
    })
  }

  return {
    folder,
    client,
    device,
    raw,
    /** Puts everything this page created in the trash (the user can still restore it). */
    cleanUp: () => (root ? raw(`${DRIVE_API}/files/${root}`, { method: 'PATCH', body: '{"trashed":true}', headers: { 'Content-Type': 'application/json' } }) : Promise.resolve(null)),
  }
}

export type Lab = ReturnType<typeof createLab>
