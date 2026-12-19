import type { DriveFile, DriveUser } from '@/types/google'
import { DriveApiError, type AuthLossReason } from './driveErrors'

export const DRIVE_API = 'https://www.googleapis.com/drive/v3'
export const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'

/**
 * Private marker on the DrivePad folder. `appProperties` are visible only to
 * this app (same OAuth client project), so a folder the user creates by hand
 * with the same name can never be mistaken for ours.
 */
export const APP_FOLDER_MARKER = { key: 'drivepad', value: 'app-folder' } as const
export const APP_FOLDER_NAME = 'DrivePad'

/** appProperties key linking a .txt file to the local note UUID (stable across renames and devices). */
export const NOTE_ID_KEY = 'drivepadNoteId'
export const NOTE_MIME_TYPE = 'text/plain'
/** Private marker on every folder created inside DrivePad, and the key linking it to the local folder UUID. */
export const SUBFOLDER_MARKER = { key: 'drivepad', value: 'folder' } as const
export const FOLDER_ID_KEY = 'drivepadFolderId'
/**
 * Marker of a folder the app let go of. DrivePad never sends a folder to the
 * trash: that takes everything inside, and with the `drive.file` scope files
 * from other programs are left out of every listing, with no sign that they
 * exist. So a deleted folder stays in Drive as an ordinary one.
 */
export const RELEASED_MARKER = { key: 'drivepad', value: 'released' } as const
/**
 * Marker of a DrivePad folder that another one took the place of, and that still has copies of the same
 * notes. Not `released`: what is in one of those is taken to the root, and these copies must stay out.
 */
export const REPLACED_MARKER = { key: 'drivepad', value: 'replaced' } as const
/** The folder for images, inside DrivePad. */
export const ASSETS_FOLDER_MARKER = { key: 'drivepad', value: 'assets-folder' } as const
/**
 * How long a note or a folder of notes that Drive confirmed may go without ever being shown before it is taken
 * as gone. Never applied to the DrivePad and Assets folders: those are not created again (see appFolder.ts).
 */
export const UNSEEN_MS = 24 * 60 * 60_000
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3'

const FILE_FIELDS = 'id,name,mimeType,createdTime,modifiedTime,trashed,explicitlyTrashed,parents,md5Checksum,version,appProperties'
const ASSET_FIELDS = 'id,name,mimeType,createdTime,modifiedTime,trashed,explicitlyTrashed,parents,size,sha256Checksum,appProperties'

/** Moves between two folders by changing the parent: same file, same ID, no upload. */
export interface DriveMove {
  from: string
  to: string
}

export interface FolderChanges {
  name?: string
  /** Only out of the trash, never into it (see RELEASED_MARKER). */
  trashed?: false
  move?: DriveMove
}

export interface NoteFileChanges {
  /** Sent with Markdown content; plain-text files keep the type they have. */
  mimeType?: string
  name?: string
  content?: string
  trashed?: boolean
  move?: DriveMove
}

/**
 * The only Drive operations the app may perform. Deliberately narrow: there is
 * no general search. The app can only look for its own folders (by private
 * marker); every listing of notes requires the IDs of the folders to look in.
 */
export interface DriveApi {
  getUser(): Promise<DriveUser>
  /** Non-trashed folders carrying the DrivePad marker. */
  findAppFolders(): Promise<DriveFile[]>
  createAppFolder(): Promise<DriveFile>
  /** Metadata of a file by ID, or null if it does not exist / is not accessible. */
  getFile(id: string): Promise<DriveFile | null>
  /**
   * Non-trashed children of a folder THAT THE APP CAN SEE. An empty list does
   * not mean an empty folder: files from other programs are never in it.
   */
  listChildren(folderId: string): Promise<DriveFile[]>
  /** Stops managing a folder: it stays in Drive, with whatever it has, and is no longer part of DrivePad. */
  releaseFolder(id: string): Promise<DriveFile>
  /** Stops using a DrivePad folder that has only copies of what is in another one (see REPLACED_MARKER). Nothing in it changes. */
  retireAppFolder(id: string): Promise<DriveFile>

  /** File IDs to create files with, so that a creation can be repeated safely. */
  generateIds(count: number): Promise<string[]>

  // --- Note files: always scoped to a folder ID ---
  /** Every file directly in those folders, trashed ones included (needed to see remote deletions). */
  listFolderFiles(folderIds: readonly string[]): Promise<DriveFile[]>
  /** The file of a note in the folder, if one exists (any trashed state). */
  findNoteFile(folderId: string, noteId: string): Promise<DriveFile | null>
  /**
   * `id`: one from `generateIds`. Sending again with the same one never makes a second file: Drive
   * answers 409 if it exists (in the trash too), and 400 if it was deleted forever.
   */
  createNoteFile(folderId: string, note: { noteId: string; name: string; content: string; mimeType?: string; id?: string }): Promise<DriveFile>
  updateNoteFile(fileId: string, changes: NoteFileChanges): Promise<DriveFile>
  downloadContent(fileId: string): Promise<string>
  /** Moves a file between two DrivePad folders (duplicate-folder cleanup). */
  moveFile(fileId: string, fromFolderId: string, toFolderId: string): Promise<DriveFile>

  // --- Folders inside DrivePad ---
  /** Every folder created by DrivePad for this account, wherever it is now, trashed and released ones included. */
  listSubfolders(): Promise<DriveFile[]>
  /** Drive folders of one local folder, released ones excluded (more than one only after a lost response). */
  findSubfolders(folderId: string): Promise<DriveFile[]>
  createSubfolder(parentId: string, folder: { folderId: string; name: string }): Promise<DriveFile>
  updateFolder(id: string, changes: FolderChanges): Promise<DriveFile>
}

/** appProperties of an image file: the asset's UUID, and the SHA-256 of the bytes it was sent with. */
export const ASSET_ID_KEY = 'drivepadAssetId'
export const ASSET_SHA256_KEY = 'drivepadSha256'
export const ASSETS_FOLDER_NAME = 'Assets'
/** Parts of a resumable upload. Drive wants multiples of 256 KiB (but for the last one). */
export const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024

/** Where a resumable upload is: finished, or how many bytes Drive has. */
export type UploadProgress = { done: DriveFile } | { received: number }

export interface AssetUpload {
  /** One from `generateIds`: sending again with it never makes a second file. */
  id: string
  assetId: string
  sha256: string
  mime: string
  size: number
}

/**
 * Images (docs/ARCHITECTURE.md §11.8). Apart from `DriveApi`, so that the sync of notes does not see them.
 * Image files are never updated: one is created per image, with a reserved ID.
 * `signal` stops the request (timeout, or the account changed).
 *
 * The address of a resumable upload works without a token: it lives only in memory, while the upload is going on.
 */
export interface AssetDriveApi {
  /** A file or folder by ID with its size and SHA-256, or null if it does not exist / is not accessible. */
  getAssetFile(id: string): Promise<DriveFile | null>
  /** Every file directly in those folders, trashed ones included. */
  listAssetFiles(folderIds: readonly string[]): Promise<DriveFile[]>
  createAssetsFolder(parentId: string, id: string): Promise<DriveFile>
  /** Starts a resumable upload, and returns its address. */
  startAssetUpload(folderId: string, upload: AssetUpload, signal?: AbortSignal): Promise<string>
  /** Sends `chunk`, which starts at byte `start` of `total`. */
  sendAssetChunk(session: string, chunk: Blob, start: number, total: number, signal?: AbortSignal): Promise<UploadProgress>
  /** Asks how much of an interrupted upload Drive has. `not-found` (or 410): the upload must start again. */
  askAssetUpload(session: string, total: number, signal?: AbortSignal): Promise<UploadProgress>
  downloadAsset(fileId: string, signal?: AbortSignal): Promise<Blob>
  /** Out of the trash; with `move`, also into another folder (when the one it was in is lost). */
  restoreAssetFile(fileId: string, move?: DriveMove): Promise<DriveFile>
  /** `limit` null: no limit. */
  getStorageQuota(): Promise<{ limit: number | null; usage: number }>
}

// Drive IDs are URL-safe base64-like strings. Validating them prevents query injection.
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function assertDriveId(id: string): string {
  if (!DRIVE_ID.test(id)) throw new DriveApiError('unknown', 0, `ID do Drive inválido: ${JSON.stringify(id)}`)
  return id
}

function assertUuid(id: string): string {
  if (!UUID.test(id)) throw new DriveApiError('unknown', 0, `ID local inválido: ${JSON.stringify(id)}`)
  return id
}

export const folderFilesQuery = (folderIds: readonly string[]) =>
  folderIds.map((id) => `'${assertDriveId(id)}' in parents`).join(' or ')

const hasMarker = ({ key, value }: { key: string; value: string }) => `appProperties has { key='${key}' and value='${value}' }`

export const subfoldersQuery = () =>
  `mimeType = '${FOLDER_MIME_TYPE}' and (${hasMarker(SUBFOLDER_MARKER)} or ${hasMarker(RELEASED_MARKER)})`

export const subfolderQuery = (folderId: string) =>
  `mimeType = '${FOLDER_MIME_TYPE}' and appProperties has { key='${FOLDER_ID_KEY}' and value='${assertUuid(folderId)}' } and ${hasMarker(SUBFOLDER_MARKER)}`

/** Folders per listing request: keeps the query well under URL limits. */
const FOLDERS_PER_QUERY = 40

export const noteFileQuery = (folderId: string, noteId: string) =>
  `'${assertDriveId(folderId)}' in parents and appProperties has { key='${NOTE_ID_KEY}' and value='${assertUuid(noteId)}' }`

/** multipart/related body: JSON metadata + UTF-8 text content. */
function multipart(metadata: { mimeType?: string; [key: string]: unknown }, content: string): { body: Blob; contentType: string } {
  const boundary = `drivepad-${crypto.randomUUID()}`
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    JSON.stringify(metadata),
    `\r\n--${boundary}\r\nContent-Type: ${metadata.mimeType ?? NOTE_MIME_TYPE}; charset=UTF-8\r\n\r\n`,
    content,
    `\r\n--${boundary}--`,
  ])
  return { body, contentType: `multipart/related; boundary=${boundary}` }
}

const moveParams = (move?: DriveMove) =>
  move ? `&addParents=${assertDriveId(move.to)}&removeParents=${assertDriveId(move.from)}` : ''

export function isAppFolder(file: DriveFile): boolean {
  return file.mimeType === FOLDER_MIME_TYPE && file.appProperties?.[APP_FOLDER_MARKER.key] === APP_FOLDER_MARKER.value
}

export function isSubfolder(file: DriveFile): boolean {
  return file.mimeType === FOLDER_MIME_TYPE && file.appProperties?.[SUBFOLDER_MARKER.key] === SUBFOLDER_MARKER.value
}

export function isReleased(file: DriveFile): boolean {
  return file.mimeType === FOLDER_MIME_TYPE && file.appProperties?.[RELEASED_MARKER.key] === RELEASED_MARKER.value
}

export function isAssetsFolder(file: DriveFile): boolean {
  return file.mimeType === FOLDER_MIME_TYPE && file.appProperties?.[ASSETS_FOLDER_MARKER.key] === ASSETS_FOLDER_MARKER.value
}

export const appFolderQuery = () =>
  `mimeType = '${FOLDER_MIME_TYPE}' and appProperties has { key='${APP_FOLDER_MARKER.key}' and value='${APP_FOLDER_MARKER.value}' } and trashed = false`

export const childrenQuery = (folderId: string) => `'${assertDriveId(folderId)}' in parents and trashed = false`

export interface DriveClientOptions {
  /** Returns a valid OAuth access token or throws AuthRequiredError. */
  getAccessToken(): Promise<string>
  /**
   * Google refused `token` (401, or a scope error). The auth layer decides the
   * cause from its own token state and drops the token; `stale` means a newer
   * token exists and the request may be retried once with it.
   */
  onTokenRejected?(
    token: string,
    kind: 'auth' | 'scope',
    info: { httpStatus: number; apiReason: string | null },
  ): { stale: true } | { stale: false; cause: AuthLossReason }
  fetch?: typeof fetch
}

interface GoogleErrorBody {
  error?: { message?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] }
}

/** A resumable upload says how far it got with `Range: bytes=0-<last>`; without it, Drive has nothing yet. */
function progressOf(response: Response): { received: number } {
  const range = /^bytes=0-(\d+)$/.exec(response.headers.get('Range') ?? '')
  return { received: range ? Number(range[1]) + 1 : 0 }
}

/** The token goes with every request: only ever to an upload address of Drive itself. */
function assertUploadSession(session: string): string {
  if (!session.startsWith(`${DRIVE_UPLOAD}/files?`)) throw new DriveApiError('unknown', 0, 'Endereço de envio inesperado')
  return session
}

export function createDriveClient({ getAccessToken, onTokenRejected, fetch: fetchImpl = fetch }: DriveClientOptions): DriveApi & AssetDriveApi {
  /** `accept`: statuses that are answers and not errors (308 of a resumable upload). */
  async function send(url: string, init: RequestInit = {}, retried = false, accept: readonly number[] = []): Promise<Response> {
    const token = await getAccessToken()
    let response: Response
    try {
      response = await fetchImpl(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
          ...init.headers,
        },
      })
    } catch (error) {
      throw new DriveApiError('network', 0, error instanceof Error ? error.message : 'Falha de rede')
    }
    if (response.ok || accept.includes(response.status)) return response

    let reason: string | null = null
    let detailReasons: string[] = []
    let message = `Drive respondeu ${response.status}`
    try {
      const body = (await response.json()) as GoogleErrorBody
      reason = body.error?.errors?.[0]?.reason ?? null
      detailReasons = (body.error?.details ?? []).flatMap((d) => (d.reason ? [d.reason] : []))
      message = body.error?.message ?? message
    } catch {
      // Non-JSON error body: keep the status-based message.
    }
    const error = DriveApiError.fromResponse(response.status, reason, message, detailReasons)
    if ((error.kind === 'auth' || error.kind === 'scope') && onTokenRejected) {
      const outcome = onTokenRejected(token, error.kind, { httpStatus: response.status, apiReason: reason })
      // Renewed while this request was in flight: one retry with the new token.
      if (outcome.stale && !retried) return send(url, init, true, accept)
      if (!outcome.stale) throw error.withAuthCause(outcome.cause)
    }
    throw error
  }

  async function request<T>(path: string, init: RequestInit = {}, base = DRIVE_API): Promise<T> {
    const response = await send(`${base}${path}`, init)
    if (response.status === 204) return undefined as T
    try {
      return (await response.json()) as T
    } catch (error) {
      // Connection dropped while reading the body.
      throw new DriveApiError('network', 0, error instanceof Error ? error.message : 'Resposta incompleta')
    }
  }

  async function list(q: string, pageSize = 100, fields = FILE_FIELDS): Promise<DriveFile[]> {
    const files: DriveFile[] = []
    let pageToken: string | undefined
    do {
      const params = new URLSearchParams({
        q,
        spaces: 'drive',
        pageSize: String(pageSize),
        fields: `nextPageToken,incompleteSearch,files(${fields})`,
        orderBy: 'createdTime',
      })
      if (pageToken) params.set('pageToken', pageToken)
      const page = await request<{ files?: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }>(`/files?${params}`)
      // Half an answer must never be taken for "nothing there": the operation fails and is tried again.
      if (!Array.isArray(page?.files) || page.incompleteSearch) throw new DriveApiError('server', 0, 'Listagem incompleta do Google Drive')
      files.push(...page.files)
      pageToken = page.nextPageToken
    } while (pageToken)
    return files
  }

  const mark = (id: string, { key, value }: { key: string; value: string }) =>
    request<DriveFile>(`/files/${assertDriveId(id)}?fields=${FILE_FIELDS}`, {
      method: 'PATCH',
      body: JSON.stringify({ appProperties: { [key]: value } }),
    })

  return {
    async getUser() {
      const params = new URLSearchParams({ fields: 'user(permissionId,emailAddress,displayName,photoLink)' })
      const about = await request<{ user: DriveUser }>(`/about?${params}`)
      return about.user
    },

    findAppFolders: () => list(appFolderQuery()),

    createAppFolder() {
      return request<DriveFile>(`/files?fields=${FILE_FIELDS}`, {
        method: 'POST',
        body: JSON.stringify({
          name: APP_FOLDER_NAME,
          mimeType: FOLDER_MIME_TYPE,
          appProperties: { [APP_FOLDER_MARKER.key]: APP_FOLDER_MARKER.value },
        }),
      })
    },

    async getFile(id) {
      try {
        return await request<DriveFile>(`/files/${assertDriveId(id)}?fields=${FILE_FIELDS}`)
      } catch (error) {
        if (error instanceof DriveApiError && error.kind === 'not-found') return null
        throw error
      }
    },

    async listChildren(folderId) {
      return list(childrenQuery(folderId))
    },

    releaseFolder: async (id) => mark(id, RELEASED_MARKER),

    retireAppFolder: async (id) => mark(id, REPLACED_MARKER),

    async listFolderFiles(folderIds) {
      // By ID: a file moved between two requests is listed in both places, and must not look like two files.
      const files = new Map<string, DriveFile>()
      for (let i = 0; i < folderIds.length; i += FOLDERS_PER_QUERY) {
        for (const file of await list(folderFilesQuery(folderIds.slice(i, i + FOLDERS_PER_QUERY)), 1000)) files.set(file.id, file)
      }
      return [...files.values()]
    },

    async findNoteFile(folderId, noteId) {
      const files = await list(noteFileQuery(folderId, noteId))
      // Prefer a live file over a trashed one if both exist.
      return files.find((f) => !f.trashed) ?? files[0] ?? null
    },

    async generateIds(count) {
      const { ids } = await request<{ ids?: string[] }>(`/files/generateIds?count=${count}&space=drive`)
      if (!ids?.length) throw new DriveApiError('server', 0, 'O Google Drive não gerou um ID de arquivo')
      return ids
    },

    createNoteFile(folderId, { noteId, name, content, mimeType = NOTE_MIME_TYPE, id }) {
      const { body, contentType } = multipart(
        {
          ...(id ? { id: assertDriveId(id) } : {}),
          name,
          mimeType,
          parents: [assertDriveId(folderId)],
          appProperties: { [NOTE_ID_KEY]: assertUuid(noteId) },
        },
        content,
      )
      return request<DriveFile>(
        `/files?uploadType=multipart&fields=${FILE_FIELDS}`,
        { method: 'POST', body, headers: { 'Content-Type': contentType } },
        DRIVE_UPLOAD,
      )
    },

    updateNoteFile(fileId, { content, move, ...metadata }) {
      const id = assertDriveId(fileId)
      const query = `fields=${FILE_FIELDS}${moveParams(move)}`
      if (content === undefined) {
        return request<DriveFile>(`/files/${id}?${query}`, {
          method: 'PATCH',
          body: JSON.stringify(metadata),
        })
      }
      const { body, contentType } = multipart(metadata, content)
      return request<DriveFile>(
        `/files/${id}?uploadType=multipart&${query}`,
        { method: 'PATCH', body, headers: { 'Content-Type': contentType } },
        DRIVE_UPLOAD,
      )
    },

    async downloadContent(fileId) {
      const response = await send(`${DRIVE_API}/files/${assertDriveId(fileId)}?alt=media`)
      try {
        // Drive stores the bytes we uploaded (UTF-8); decode as UTF-8.
        return new TextDecoder('utf-8').decode(await response.arrayBuffer())
      } catch (error) {
        throw new DriveApiError('network', 0, error instanceof Error ? error.message : 'Download interrompido')
      }
    },

    moveFile(fileId, fromFolderId, toFolderId) {
      return this.updateNoteFile(fileId, { move: { from: fromFolderId, to: toFolderId } })
    },

    listSubfolders: () => list(subfoldersQuery(), 1000),

    findSubfolders: (folderId) => list(subfolderQuery(folderId)),

    createSubfolder(parentId, { folderId, name }) {
      return request<DriveFile>(`/files?fields=${FILE_FIELDS}`, {
        method: 'POST',
        body: JSON.stringify({
          name,
          mimeType: FOLDER_MIME_TYPE,
          parents: [assertDriveId(parentId)],
          appProperties: { [SUBFOLDER_MARKER.key]: SUBFOLDER_MARKER.value, [FOLDER_ID_KEY]: assertUuid(folderId) },
        }),
      })
    },

    updateFolder(id, { move, ...metadata }) {
      return request<DriveFile>(`/files/${assertDriveId(id)}?fields=${FILE_FIELDS}${moveParams(move)}`, {
        method: 'PATCH',
        body: JSON.stringify(metadata),
      })
    },

    // ---------- Images ----------

    async getAssetFile(id) {
      try {
        return await request<DriveFile>(`/files/${assertDriveId(id)}?fields=${ASSET_FIELDS}`)
      } catch (error) {
        if (error instanceof DriveApiError && error.kind === 'not-found') return null
        throw error
      }
    },

    async listAssetFiles(folderIds) {
      const files = new Map<string, DriveFile>()
      for (let i = 0; i < folderIds.length; i += FOLDERS_PER_QUERY) {
        for (const file of await list(folderFilesQuery(folderIds.slice(i, i + FOLDERS_PER_QUERY)), 1000, ASSET_FIELDS)) files.set(file.id, file)
      }
      return [...files.values()]
    },

    createAssetsFolder(parentId, id) {
      return request<DriveFile>(`/files?fields=${ASSET_FIELDS}`, {
        method: 'POST',
        body: JSON.stringify({
          id: assertDriveId(id),
          name: ASSETS_FOLDER_NAME,
          mimeType: FOLDER_MIME_TYPE,
          parents: [assertDriveId(parentId)],
          appProperties: { [ASSETS_FOLDER_MARKER.key]: ASSETS_FOLDER_MARKER.value },
        }),
      })
    },

    async startAssetUpload(folderId, { id, assetId, sha256, mime, size }, signal) {
      const response = await send(`${DRIVE_UPLOAD}/files?uploadType=resumable&fields=${ASSET_FIELDS}`, {
        method: 'POST',
        signal,
        headers: { 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size) },
        body: JSON.stringify({
          id: assertDriveId(id),
          name: `${assertUuid(assetId)}.${mime.split('/')[1]}`,
          mimeType: mime,
          parents: [assertDriveId(folderId)],
          appProperties: { [ASSET_ID_KEY]: assetId, [ASSET_SHA256_KEY]: sha256 },
        }),
      })
      const session = response.headers.get('Location')
      if (!session) throw new DriveApiError('server', 0, 'O Google Drive não informou o endereço de envio')
      return assertUploadSession(session)
    },

    async sendAssetChunk(session, chunk, start, total, signal) {
      const response = await send(
        assertUploadSession(session),
        { method: 'PUT', signal, body: chunk, headers: { 'Content-Range': `bytes ${start}-${start + chunk.size - 1}/${total}` } },
        false,
        [308],
      )
      return uploadAnswer(response)
    },

    async askAssetUpload(session, total, signal) {
      const response = await send(assertUploadSession(session), { method: 'PUT', signal, headers: { 'Content-Range': `bytes */${total}` } }, false, [308])
      return uploadAnswer(response)
    },

    async downloadAsset(fileId, signal) {
      const response = await send(`${DRIVE_API}/files/${assertDriveId(fileId)}?alt=media`, { signal })
      try {
        return await response.blob()
      } catch (error) {
        throw new DriveApiError('network', 0, error instanceof Error ? error.message : 'Download interrompido')
      }
    },

    restoreAssetFile(fileId, move) {
      return request<DriveFile>(`/files/${assertDriveId(fileId)}?fields=${ASSET_FIELDS}${moveParams(move)}`, {
        method: 'PATCH',
        body: JSON.stringify({ trashed: false }),
      })
    },

    async getStorageQuota() {
      const { storageQuota } = await request<{ storageQuota?: { limit?: string; usage?: string } }>('/about?fields=storageQuota(limit,usage)')
      const limit = Number(storageQuota?.limit)
      return { limit: storageQuota?.limit && Number.isFinite(limit) ? limit : null, usage: Number(storageQuota?.usage) || 0 }
    },
  }

  async function uploadAnswer(response: Response): Promise<UploadProgress> {
    if (response.status === 308) return progressOf(response)
    try {
      return { done: (await response.json()) as DriveFile }
    } catch (error) {
      throw new DriveApiError('network', 0, error instanceof Error ? error.message : 'Resposta incompleta')
    }
  }
}
