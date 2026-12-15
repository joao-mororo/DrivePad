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
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3'

const FILE_FIELDS = 'id,name,mimeType,createdTime,modifiedTime,trashed,parents,md5Checksum,version,appProperties'

export interface NoteFileChanges {
  /** Sent with Markdown content; plain-text files keep the type they have. */
  mimeType?: string
  name?: string
  content?: string
  trashed?: boolean
}

/**
 * The only Drive operations the app may perform. Deliberately narrow: there is
 * no general search. Outside the DrivePad folder the app can only look for the
 * folder itself (by private marker); every file listing requires the folder ID.
 */
export interface DriveApi {
  getUser(): Promise<DriveUser>
  /** Non-trashed folders carrying the DrivePad marker. */
  findAppFolders(): Promise<DriveFile[]>
  createAppFolder(): Promise<DriveFile>
  /** Metadata of a file by ID, or null if it does not exist / is not accessible. */
  getFile(id: string): Promise<DriveFile | null>
  /** Non-trashed children of a folder. */
  listChildren(folderId: string, options?: { pageSize?: number }): Promise<DriveFile[]>
  /** Moves a file to the trash (recoverable for 30 days). */
  trash(id: string): Promise<void>

  // --- Note files: always scoped to a folder ID ---
  /** Every file in the folder, trashed ones included (needed to see remote deletions). */
  listFolderFiles(folderId: string): Promise<DriveFile[]>
  /** The file of a note in the folder, if one exists (any trashed state). */
  findNoteFile(folderId: string, noteId: string): Promise<DriveFile | null>
  createNoteFile(folderId: string, note: { noteId: string; name: string; content: string; mimeType?: string }): Promise<DriveFile>
  updateNoteFile(fileId: string, changes: NoteFileChanges): Promise<DriveFile>
  downloadContent(fileId: string): Promise<string>
  /** Moves a file between two DrivePad folders (duplicate-folder cleanup). */
  moveFile(fileId: string, fromFolderId: string, toFolderId: string): Promise<DriveFile>
}

// Drive IDs are URL-safe base64-like strings. Validating them prevents query injection.
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/
const NOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function assertDriveId(id: string): string {
  if (!DRIVE_ID.test(id)) throw new DriveApiError('unknown', 0, `ID do Drive inválido: ${JSON.stringify(id)}`)
  return id
}

function assertNoteId(id: string): string {
  if (!NOTE_ID.test(id)) throw new DriveApiError('unknown', 0, `ID de anotação inválido: ${JSON.stringify(id)}`)
  return id
}

export const folderFilesQuery = (folderId: string) => `'${assertDriveId(folderId)}' in parents`

export const noteFileQuery = (folderId: string, noteId: string) =>
  `'${assertDriveId(folderId)}' in parents and appProperties has { key='${NOTE_ID_KEY}' and value='${assertNoteId(noteId)}' }`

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

export function isAppFolder(file: DriveFile): boolean {
  return file.mimeType === FOLDER_MIME_TYPE && file.appProperties?.[APP_FOLDER_MARKER.key] === APP_FOLDER_MARKER.value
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

export function createDriveClient({ getAccessToken, onTokenRejected, fetch: fetchImpl = fetch }: DriveClientOptions): DriveApi {
  async function send(url: string, init: RequestInit = {}, retried = false): Promise<Response> {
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
    if (response.ok) return response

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
      if (outcome.stale && !retried) return send(url, init, true)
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

  async function list(q: string, pageSize = 100): Promise<DriveFile[]> {
    const files: DriveFile[] = []
    let pageToken: string | undefined
    do {
      const params = new URLSearchParams({
        q,
        spaces: 'drive',
        pageSize: String(pageSize),
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        orderBy: 'createdTime',
      })
      if (pageToken) params.set('pageToken', pageToken)
      const page = await request<{ files?: DriveFile[]; nextPageToken?: string }>(`/files?${params}`)
      files.push(...(page.files ?? []))
      pageToken = page.nextPageToken
    } while (pageToken)
    return files
  }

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

    async listChildren(folderId, options) {
      if (options?.pageSize) {
        const params = new URLSearchParams({
          q: childrenQuery(folderId),
          spaces: 'drive',
          pageSize: String(options.pageSize),
          fields: `files(${FILE_FIELDS})`,
        })
        const page = await request<{ files?: DriveFile[] }>(`/files?${params}`)
        return page.files ?? []
      }
      return list(childrenQuery(folderId))
    },

    async trash(id) {
      await request<DriveFile>(`/files/${assertDriveId(id)}?fields=id`, {
        method: 'PATCH',
        body: JSON.stringify({ trashed: true }),
      })
    },

    listFolderFiles: (folderId) => list(folderFilesQuery(folderId)),

    async findNoteFile(folderId, noteId) {
      const files = await list(noteFileQuery(folderId, noteId))
      // Prefer a live file over a trashed one if both exist.
      return files.find((f) => !f.trashed) ?? files[0] ?? null
    },

    createNoteFile(folderId, { noteId, name, content, mimeType = NOTE_MIME_TYPE }) {
      const { body, contentType } = multipart(
        {
          name,
          mimeType,
          parents: [assertDriveId(folderId)],
          appProperties: { [NOTE_ID_KEY]: assertNoteId(noteId) },
        },
        content,
      )
      return request<DriveFile>(
        `/files?uploadType=multipart&fields=${FILE_FIELDS}`,
        { method: 'POST', body, headers: { 'Content-Type': contentType } },
        DRIVE_UPLOAD,
      )
    },

    updateNoteFile(fileId, { content, ...metadata }) {
      const id = assertDriveId(fileId)
      if (content === undefined) {
        return request<DriveFile>(`/files/${id}?fields=${FILE_FIELDS}`, {
          method: 'PATCH',
          body: JSON.stringify(metadata),
        })
      }
      const { body, contentType } = multipart(metadata, content)
      return request<DriveFile>(
        `/files/${id}?uploadType=multipart&fields=${FILE_FIELDS}`,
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
      const params = new URLSearchParams({
        addParents: assertDriveId(toFolderId),
        removeParents: assertDriveId(fromFolderId),
        fields: FILE_FIELDS,
      })
      return request<DriveFile>(`/files/${assertDriveId(fileId)}?${params}`, { method: 'PATCH', body: '{}' })
    },
  }
}
