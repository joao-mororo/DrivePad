import { DrivePadDatabase } from '@/database/db'
import { validateImage } from '@/features/assets/validateImage'
import { createAssetSyncEngine, type AssetDrive } from '@/services/assets/assetSyncEngine'
import { createAssetSyncStore } from '@/services/assets/assetSyncStore'
import { createDriveClient, DRIVE_API, FOLDER_MIME_TYPE, APP_FOLDER_MARKER, type DriveApi } from '@/services/google/driveClient'
import { createAccountsRepository } from '@/services/storage/accountsRepository'
import { createAssetsRepository } from '@/services/storage/assetsRepository'
import { createNotesRepository } from '@/services/storage/notesRepository'
import type { FakeDrive } from '@/test/fakeDrive'
import { createDevice } from '@/test/syncHarness'
import type { DriveFile } from '@/types/google'

export const UPLOAD = 'https://www.googleapis.com/upload/drive'
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * What to do with the next request that goes to the upload address of Drive (a note file, or a part of an image).
 * - `drop`: let it finish, then throw its answer away.
 * - `cut`: give up after some time, as the app does, wherever the request is by then.
 * - `before`: run something else first (another device writing after this one checked the file), then send it.
 * - `offline`: it never leaves, as with no network.
 * - `pass`: nothing (to reach the request after it).
 */
export type Fault = { kind: 'drop' } | { kind: 'cut'; ms: number } | { kind: 'before'; run: () => Promise<unknown> } | { kind: 'offline' } | { kind: 'pass' }

/** One request, as the image checks need to see it. No address, token or ID: only what kind it was. */
export interface Logged {
  kind: 'generateIds' | 'get' | 'list' | 'start' | 'part' | 'ask' | 'download' | 'change' | 'create' | 'about' | 'other'
  /** For `get`: the ID read, compared by the checks and never reported. */
  fileId?: string
  /** For `part`: the first byte sent. */
  from?: number
  /** `Range` of a 308, as the page could read it (null: not readable, or none). */
  range?: string | null
  status: number | 'no network' | 'dropped' | 'cut'
}

function kindOf(url: URL, method: string): Logged['kind'] {
  const upload = url.href.startsWith(UPLOAD)
  if (url.pathname.endsWith('/generateIds')) return 'generateIds'
  if (url.pathname.endsWith('/about')) return 'about'
  if (upload && method === 'POST') return url.searchParams.get('uploadType') === 'resumable' ? 'start' : 'create'
  if (upload && method === 'PUT') return 'part'
  if (method === 'POST') return 'create'
  if (method === 'PATCH') return 'change'
  if (method !== 'GET') return 'other'
  if (url.searchParams.get('alt') === 'media') return 'download'
  return /\/files\/[^/]+$/.test(url.pathname) ? 'get' : 'list'
}

/**
 * The only way this page talks to Drive. It can write only inside a folder of its own: creations must have one of
 * its folders as the parent, and changes must be to files it created, or to an upload it started. Nothing is ever
 * deleted forever.
 */
export function createLab(getAccessToken: () => Promise<string>, fetchImpl: typeof fetch) {
  const mine = new Set<string>()
  /** Upload addresses this page started: only these may receive the parts of an image. In memory only. */
  const uploads = new Set<string>()
  let root: string | null = null

  async function guarded(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const fileId = /\/files\/([^/?]+)/.exec(url.pathname)?.[1]
    const isUploadPart = method === 'PUT' && url.searchParams.get('uploadType') === 'resumable' && !fileId
    if (method !== 'GET') {
      if (method === 'POST' && url.pathname.endsWith('/files')) {
        const text = typeof init.body === 'string' ? init.body : await (init.body as Blob).text()
        const { id, parents } = JSON.parse(/\{.*\}/.exec(text)![0]) as { id?: string; parents?: string[] }
        if (root !== null && !(parents?.length === 1 && mine.has(parents[0]))) throw new Error('refused: creation outside the test folder')
        // Before the answer: it may never come.
        if (id) mine.add(id)
      } else if (isUploadPart) {
        if (!uploads.has(url.href)) throw new Error('refused: an upload this page did not start')
      } else if (!((method === 'PATCH' || method === 'PUT') && fileId && mine.has(fileId))) throw new Error(`refused: ${method} on something this page did not create`)
      const target = url.searchParams.get('addParents')
      if (target && !mine.has(target)) throw new Error('refused: move out of the test folder')
    }
    const response = await fetchImpl(input, init)
    if (method === 'POST' && url.searchParams.get('uploadType') === 'resumable') {
      const session = response.headers.get('Location')
      if (session) uploads.add(session)
    }
    return response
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

  /** The app's own Drive client, with faults on demand and a log of its requests. */
  function client({ slowParts = 0 }: { slowParts?: number } = {}) {
    const faults: Fault[] = []
    const log: Logged[] = []
    const api = createDriveClient({
      getAccessToken,
      fetch: async (input, init = {}) => {
        const url = new URL(String(input))
        const entry: Logged = { kind: kindOf(url, init.method ?? 'GET'), status: 0 }
        if (entry.kind === 'get') entry.fileId = /\/files\/([^/?]+)/.exec(url.pathname)?.[1]
        if (entry.kind === 'part') {
          const range = new Headers(init.headers).get('Content-Range') ?? ''
          entry.from = /^bytes (\d+)-/.exec(range) ? Number(/^bytes (\d+)-/.exec(range)![1]) : undefined
          if (entry.from === undefined) entry.kind = 'ask'
          else if (slowParts) await pause(slowParts)
        }
        log.push(entry)
        const fault = url.href.startsWith(UPLOAD) ? faults.shift() : undefined
        if (fault?.kind === 'offline') {
          entry.status = 'no network'
          throw new TypeError('no network (test)')
        }
        if (fault?.kind === 'before') await fault.run()
        try {
          const response = await guarded(input, fault?.kind === 'cut' ? { ...init, signal: AbortSignal.timeout(fault.ms) } : init)
          entry.status = response.status
          if (response.status === 308) entry.range = response.headers.get('Range')
          if (fault?.kind === 'drop') {
            await response.arrayBuffer()
            entry.status = 'dropped'
            throw new TypeError('answer dropped by the test')
          }
          return response
        } catch (error) {
          if (fault?.kind === 'cut') entry.status = 'cut'
          throw error
        }
      },
    })
    return { api, fail: (...more: Fault[]) => void faults.push(...more), log }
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

  /**
   * A device with the app's real sync of images (engine, records, database), that takes a test folder for the
   * DrivePad one. Its database keeps the given name, so that a test can go on after the page is opened again.
   */
  async function imageDevice(folderId: string, { name = `drive-check-${crypto.randomUUID()}`, slowParts = 0 } = {}) {
    const { api, fail, log } = client({ slowParts })
    const images: AssetDrive = {
      generateIds: api.generateIds,
      getAssetFile: api.getAssetFile,
      listAssetFiles: api.listAssetFiles,
      createAssetsFolder: api.createAssetsFolder,
      startAssetUpload: api.startAssetUpload,
      sendAssetChunk: api.sendAssetChunk,
      askAssetUpload: api.askAssetUpload,
      downloadAsset: api.downloadAsset,
      restoreAssetFile: api.restoreAssetFile,
      getStorageQuota: api.getStorageQuota,
    }
    const db = new DrivePadDatabase(name)
    await db.open()
    const accounts = createAccountsRepository(db)
    await accounts.connect({ permissionId: 'lab', emailAddress: 'lab@example.com', displayName: 'Lab' })
    await accounts.setFolder('lab', folderId)
    const notes = createNotesRepository(db)
    const assets = createAssetsRepository(db)
    const store = createAssetSyncStore(db)
    const engine = () => createAssetSyncEngine({ driveFor: () => images, store, assets, accounts, storageEstimate: () => navigator.storage.estimate() })
    let current = engine()
    return {
      api,
      fail,
      log,
      db,
      assets,
      /** An image on this device, shown by a note. */
      async addImage(bytes: Uint8Array<ArrayBuffer>) {
        const asset = await assets.create(await validateImage(new Blob([bytes], { type: 'image/png' })))
        await notes.create({ format: 'markdown', content: `![](drivepad-asset:${asset.id})`, accountId: 'lab' })
        return asset
      },
      run: () => current.run('lab'),
      /** Runs until nothing is waiting, letting each retry go at once. Returns how many runs it took. */
      async settle(assetId: string, max = 8) {
        for (let run = 1; run <= max; run++) {
          await db.assetFiles.toCollection().modify({ nextAttemptAt: 0 })
          await current.run('lab')
          if ((await store.get('lab', assetId))?.status === 'synced') return run
          await pause(1000)
        }
        return null
      },
      record: (assetId: string) => store.get('lab', assetId),
      /** The page opened again: the same database, and nothing of this one's memory (no upload address). */
      reopen() {
        current = engine()
      },
      close: () => db.delete(),
    }
  }

  return {
    folder,
    client,
    device,
    imageDevice,
    raw,
    /** Folders this page created before it was opened again (a test in two steps). */
    adopt(ids: { root: string; others: string[] }) {
      root = ids.root
      for (const id of [ids.root, ...ids.others]) mine.add(id)
    },
    get root() {
      return root
    },
    /** Puts everything this page created in the trash (the user can still restore it). */
    cleanUp: () => (root ? raw(`${DRIVE_API}/files/${root}`, { method: 'PATCH', body: '{"trashed":true}', headers: { 'Content-Type': 'application/json' } }) : Promise.resolve(null)),
  }
}

export type Lab = ReturnType<typeof createLab>
