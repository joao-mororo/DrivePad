import type { AssetDriveApi, AssetUpload, DriveApi, DriveMove, NoteFileChanges, UploadProgress } from '@/services/google/driveClient'
import {
  APP_FOLDER_MARKER,
  APP_FOLDER_NAME,
  ASSET_ID_KEY,
  ASSET_SHA256_KEY,
  ASSETS_FOLDER_MARKER,
  ASSETS_FOLDER_NAME,
  FOLDER_ID_KEY,
  FOLDER_MIME_TYPE,
  isReleased,
  isSubfolder,
  NOTE_ID_KEY,
  NOTE_MIME_TYPE,
  RELEASED_MARKER,
  REPLACED_MARKER,
  SUBFOLDER_MARKER,
} from '@/services/google/driveClient'
import { AuthRequiredError, DriveApiError } from '@/services/google/driveErrors'
import { GIS_CAPABILITIES, type AuthorizeOptions } from '@/services/google/googleAuth'
import type { DriveFile, DriveUser } from '@/types/google'
import { md5 } from '@/utils/md5'
import { sha256Sync } from './sha256Sync'

interface StoredFile extends DriveFile {
  ownerId: string
  /** Explicitly trashed (a file inside a trashed folder is also in the trash: see isTrashed). */
  trashed: boolean
  parents: string[]
  /** drive.file semantics: the app only sees files it created. */
  createdByApp: boolean
  content?: string
  /** Content of an image. */
  bytes?: Uint8Array
}

/** A resumable upload in progress. Its address is the only thing needed to go on with it. */
interface UploadSession {
  ownerId: string
  folderId: string
  upload: AssetUpload
  bytes: Uint8Array
  received: number
  fileId?: string
}

type Api = DriveApi & AssetDriveApi
type Method = keyof Api

/** A `#n` suffix tells apart successive tokens of the same user. */
export const tokenFor = (user: DriveUser) => `token:${user.permissionId}`

/**
 * In-memory Google Drive shared by several users and "devices". Each call
 * yields to the event loop, so concurrent callers interleave like real
 * network requests do. `md5Checksum` and `version` behave like Drive's.
 */
export class FakeDrive {
  readonly users = new Map<string, DriveUser>()
  readonly files = new Map<string, StoredFile>()
  readonly calls: { userId: string; method: Method; args: unknown[] }[] = []
  private failures: { method: Method; error: Error; afterApply: boolean | 'late' }[] = []
  private late: (() => void)[] = []
  /** Runs while a request is "in flight", before Drive applies it (to simulate concurrent local edits). */
  onCall: ((method: Method) => void | Promise<void>) | null = null
  /** Files that searches and listings do not show yet (Drive's index lags behind; reading by ID never does). */
  readonly lagging = new Set<string>()
  /** Files that nothing shows yet, not even reading them by ID: right after a lost answer, a 404 proves nothing. */
  readonly unseen = new Set<string>()
  /** Every note file or folder created from now on starts as unseen, although its creation is confirmed. */
  hideNew = false
  /** Bytes each user may store (null: no limit). */
  storageLimit: number | null = null
  /** The next downloads end after this many bytes, as when the connection drops while reading. */
  cutDownloads: number[] = []
  readonly sessions = new Map<string, UploadSession>()
  /**
   * Whether Drive looks at the reserved ID when a resumable upload starts, or only when its last part arrives.
   * Not known for the real Drive (scripts/drive-check, 5.4): the app must be right either way.
   */
  idCheckedAtStart = true
  private readonly reserved = new Set<string>()
  private readonly deletedForever = new Set<string>()
  private clock = Date.UTC(2026, 0, 1)
  private seq = 0

  addUser(permissionId: string, email = `${permissionId}@example.com`): DriveUser {
    const user = { permissionId, emailAddress: email, displayName: permissionId.toUpperCase() }
    this.users.set(permissionId, user)
    return user
  }

  /** A file the user created by hand in Drive (invisible to the app under drive.file). */
  addUserFile(ownerId: string, file: Partial<DriveFile> & { name: string; parents?: string[]; content?: string }): StoredFile {
    return this.store({ mimeType: 'text/plain', ...file, ownerId, parents: file.parents ?? ['root'], createdByApp: false })
  }

  /** A file the app created (e.g. a note), for tests that need a non-empty folder. */
  addAppFile(
    ownerId: string,
    file: { name: string; parents: string[]; mimeType?: string; content?: string; appProperties?: Record<string, string> },
  ): StoredFile {
    return this.store({ mimeType: 'text/plain', ...file, ownerId, createdByApp: true })
  }

  /**
   * Makes the next call of `method` fail. With `afterApply`, the change is
   * applied in Drive but the response is lost (crash/timeout after success).
   * With `late`, Drive applies it only when `applyLate` is called: the device gave up, the request did not.
   */
  failNext(method: Method, error: Error, { afterApply = false }: { afterApply?: boolean | 'late' } = {}) {
    this.failures.push({ method, error, afterApply })
  }

  /** Applies what was left on its way. Nobody gets the answers, refusals included: they are returned here. */
  applyLate(): unknown[] {
    return this.late.splice(0).map((apply) => {
      try {
        return apply()
      } catch (error) {
        return error
      }
    })
  }

  clearFailures() {
    this.failures = []
  }

  appFolders(ownerId: string, { includeTrashed = false } = {}): StoredFile[] {
    return [...this.files.values()].filter(
      (f) =>
        f.ownerId === ownerId &&
        f.createdByApp &&
        f.mimeType === FOLDER_MIME_TYPE &&
        f.appProperties?.[APP_FOLDER_MARKER.key] === APP_FOLDER_MARKER.value &&
        (includeTrashed || !this.isTrashed(f)),
    )
  }

  /** Note files of a user (optionally in one folder), trashed ones excluded unless asked. */
  noteFiles(ownerId: string, { folderId, includeTrashed = false }: { folderId?: string; includeTrashed?: boolean } = {}) {
    return [...this.files.values()].filter(
      (f) =>
        f.ownerId === ownerId &&
        f.appProperties?.[NOTE_ID_KEY] &&
        (!folderId || f.parents.includes(folderId)) &&
        (includeTrashed || !this.isTrashed(f)),
    )
  }

  noteFile(noteId: string): StoredFile | undefined {
    return [...this.files.values()].find((f) => f.appProperties?.[NOTE_ID_KEY] === noteId && !this.isTrashed(f))
  }

  /** A file is in the trash if it was trashed or if any folder above it was, as in Drive. */
  isTrashed(file: StoredFile): boolean {
    return file.trashed || file.parents.some((p) => this.files.has(p) && this.isTrashed(this.files.get(p)!))
  }

  /** Live DrivePad folders of a user, by name (the app folder itself excluded). */
  subfolder(name: string): StoredFile | undefined {
    return [...this.files.values()].find((f) => isSubfolder(f) && f.name === name && !this.isTrashed(f))
  }

  /** "Estudos/Bíblia/Gênesis.md" of every live note, sorted: the hierarchy as someone browsing Drive sees it. */
  tree(ownerId: string): string[] {
    const path = (file: StoredFile): string => {
      const parent = this.files.get(file.parents[0])
      return parent && isSubfolder(parent) ? `${path(parent)}/${file.name}` : file.name
    }
    return this.noteFiles(ownerId).map(path).sort()
  }

  count(method: Method, userId?: string): number {
    return this.calls.filter((c) => c.method === method && (!userId || c.userId === userId)).length
  }

  /** Image files of a user, trashed ones included. */
  assetFiles(ownerId: string, assetId?: string): StoredFile[] {
    return [...this.files.values()].filter(
      (f) => f.ownerId === ownerId && f.appProperties?.[ASSET_ID_KEY] !== undefined && (!assetId || f.appProperties[ASSET_ID_KEY] === assetId),
    )
  }

  /** Image folders of a user, trashed ones included. */
  assetsFolders(ownerId: string): StoredFile[] {
    return [...this.files.values()].filter(
      (f) => f.ownerId === ownerId && f.mimeType === FOLDER_MIME_TYPE && f.appProperties?.[ASSETS_FOLDER_MARKER.key] === ASSETS_FOLDER_MARKER.value,
    )
  }

  /** An image file the app made (on another device, or damaged on the way): `sha256` is what its appProperties claim. */
  addAssetFile(
    ownerId: string,
    folderId: string,
    { assetId, bytes, sha256 = sha256Sync(bytes), mime = 'image/png', id }: { assetId: string; bytes: Uint8Array; sha256?: string; mime?: string; id?: string },
  ): StoredFile {
    return this.store({
      ...(id ? { id } : {}),
      name: `${assetId}.png`,
      mimeType: mime,
      parents: [folderId],
      appProperties: { [ASSET_ID_KEY]: assetId, [ASSET_SHA256_KEY]: sha256 },
      ownerId,
      createdByApp: true,
      bytes,
    })
  }

  /** Resumable uploads stop working after a while (about a week in Drive). */
  expireSessions() {
    this.sessions.clear()
  }

  usage(ownerId: string): number {
    return [...this.files.values()].filter((f) => f.ownerId === ownerId).reduce((sum, f) => sum + (f.bytes?.length ?? 0), 0)
  }

  // --- Changes made by the user directly in Google Drive (web UI, another app) ---

  userEdit(fileId: string, changes: { content?: string; name?: string }) {
    this.mutate(this.mustGet(fileId), changes)
  }

  /** Trashing a folder puts everything inside it in the trash, as in Drive (see isTrashed). */
  userTrash(fileId: string) {
    this.mutate(this.mustGet(fileId), { trashed: true })
  }

  /** Permanently deletes (emptied trash). */
  userDeleteForever(fileId: string) {
    this.files.delete(fileId)
    this.deletedForever.add(fileId)
  }

  userMove(fileId: string, newParent: string) {
    this.mutate(this.mustGet(fileId), { move: { from: this.mustGet(fileId).parents[0], to: newParent } })
  }

  /** Who a token belongs to (for accountService's `identify`). */
  identify = (token: string) => this.client(async () => token).getUser()

  /** A Drive client acting as whoever owns the token returned by `getAccessToken`. */
  client(getAccessToken: () => Promise<string>): Api {
    const call = async <T>(method: Method, args: unknown[], fn: (user: DriveUser) => T): Promise<T> => {
      const token = await getAccessToken()
      await new Promise((resolve) => setTimeout(resolve, 0))
      const user = [...this.users.values()].find((u) => tokenFor(u) === token.split('#')[0])
      if (!user) throw new DriveApiError('auth', 401, 'Invalid Credentials', 'authError')
      this.calls.push({ userId: user.permissionId, method, args })
      await this.onCall?.(method)
      const index = this.failures.findIndex((f) => f.method === method)
      if (index !== -1) {
        const failure = this.failures.splice(index, 1)[0]
        if (failure.afterApply === 'late') this.late.push(() => fn(user))
        else if (failure.afterApply) fn(user)
        throw failure.error
      }
      return fn(user)
    }
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    const visible = (user: DriveUser, id: string) => {
      const file = this.files.get(id)
      return file && file.ownerId === user.permissionId && file.createdByApp && !this.unseen.has(id) ? file : undefined
    }
    const mustSee = (user: DriveUser, id: string) => {
      const file = visible(user, id)
      if (!file) throw new DriveApiError('not-found', 404, `File not found: ${id}`)
      return file
    }
    /** A place to create in: known by its ID, even if it is not shown yet. */
    const mustHave = (user: DriveUser, id: string) => {
      if (!this.unseen.has(id) || this.files.get(id)?.ownerId !== user.permissionId) mustSee(user, id)
    }
    const listed = (user: DriveUser, f: StoredFile) => visible(user, f.id) !== undefined && !this.lagging.has(f.id)
    const publicView = (file: StoredFile): DriveFile => {
      // Strip fake-only fields; what remains is what Drive's API returns.
      const { ownerId: _ownerId, createdByApp: _createdByApp, content: _content, bytes: _bytes, appProperties, parents, ...rest } = file
      return {
        ...rest,
        trashed: this.isTrashed(file),
        explicitlyTrashed: file.trashed,
        parents: [...parents],
        ...(appProperties ? { appProperties: { ...appProperties } } : {}),
      }
    }

    return {
      getUser: () => call('getUser', [], (user) => ({ ...user })),
      findAppFolders: () => call('findAppFolders', [], (user) => this.appFolders(user.permissionId).filter((f) => listed(user, f)).map(publicView)),
      createAppFolder: () =>
        call('createAppFolder', [], (user) =>
          publicView(
            this.store({
              name: APP_FOLDER_NAME,
              mimeType: FOLDER_MIME_TYPE,
              appProperties: { [APP_FOLDER_MARKER.key]: APP_FOLDER_MARKER.value },
              ownerId: user.permissionId,
              parents: ['root'],
              createdByApp: true,
            }),
          ),
        ),
      getFile: (id) =>
        call('getFile', [id], (user) => {
          const file = visible(user, id)
          return file ? publicView(file) : null
        }),
      listChildren: (folderId) =>
        call('listChildren', [folderId], (user) =>
          [...this.files.values()]
            .filter((f) => listed(user, f) && !this.isTrashed(f) && f.parents.includes(folderId))
            .map(publicView),
        ),
      releaseFolder: (id) =>
        call('releaseFolder', [id], (user) => {
          const file = this.mutate(mustSee(user, id), {})
          file.appProperties = { ...file.appProperties, [RELEASED_MARKER.key]: RELEASED_MARKER.value }
          return publicView(file)
        }),
      retireAppFolder: (id) =>
        call('retireAppFolder', [id], (user) => {
          const file = this.mutate(mustSee(user, id), {})
          file.appProperties = { ...file.appProperties, [REPLACED_MARKER.key]: REPLACED_MARKER.value }
          return publicView(file)
        }),
      listFolderFiles: (folderIds) =>
        call('listFolderFiles', [folderIds], (user) =>
          [...this.files.values()].filter((f) => listed(user, f) && f.parents.some((p) => folderIds.includes(p))).map(publicView),
        ),
      findNoteFile: (folderId, noteId) =>
        call('findNoteFile', [folderId, noteId], (user) => {
          const matches = [...this.files.values()].filter(
            (f) => listed(user, f) && f.parents.includes(folderId) && f.appProperties?.[NOTE_ID_KEY] === noteId,
          )
          const file = matches.find((f) => !this.isTrashed(f)) ?? matches[0]
          return file ? publicView(file) : null
        }),
      generateIds: (count) =>
        call('generateIds', [count], () =>
          Array.from({ length: count }, () => {
            const id = `reserved${String(++this.seq).padStart(6, '0')}`
            this.reserved.add(id)
            return id
          }),
        ),
      createNoteFile: (folderId, { noteId, name, content, mimeType = NOTE_MIME_TYPE, id }) =>
        call('createNoteFile', [folderId, noteId, name], (user) => {
          mustHave(user, folderId)
          if (id && this.files.has(id)) throw new DriveApiError('unknown', 409, 'A file already exists with the provided ID.', 'fileIdInUse')
          if (id && (!this.reserved.has(id) || this.deletedForever.has(id))) throw new DriveApiError('unknown', 400, 'The provided file ID is not usable.', 'fileIdNotUsable')
          return publicView(
            this.store({
              ...(id ? { id } : {}),
              name,
              mimeType,
              parents: [folderId],
              appProperties: { [NOTE_ID_KEY]: noteId },
              ownerId: user.permissionId,
              createdByApp: true,
              content,
            }),
          )
        }),
      updateNoteFile: (fileId, changes: NoteFileChanges) =>
        call('updateNoteFile', [fileId, changes], (user) => publicView(this.mutate(mustSee(user, fileId), changes))),
      downloadContent: (fileId) =>
        call('downloadContent', [fileId], (user) => mustSee(user, fileId).content ?? ''),
      moveFile: (fileId, from, to) =>
        call('moveFile', [fileId, from, to], (user) => {
          return publicView(this.mutate(mustSee(user, fileId), { move: { from, to } }))
        }),
      listSubfolders: () =>
        call('listSubfolders', [], (user) => [...this.files.values()].filter((f) => listed(user, f) && (isSubfolder(f) || isReleased(f))).map(publicView)),
      findSubfolders: (folderId) =>
        call('findSubfolders', [folderId], (user) =>
          [...this.files.values()].filter((f) => listed(user, f) && isSubfolder(f) && f.appProperties?.[FOLDER_ID_KEY] === folderId).map(publicView),
        ),
      createSubfolder: (parentId, { folderId, name }) =>
        call('createSubfolder', [parentId, folderId, name], (user) => {
          mustHave(user, parentId)
          return publicView(
            this.store({
              name,
              mimeType: FOLDER_MIME_TYPE,
              parents: [parentId],
              appProperties: { [SUBFOLDER_MARKER.key]: SUBFOLDER_MARKER.value, [FOLDER_ID_KEY]: folderId },
              ownerId: user.permissionId,
              createdByApp: true,
            }),
          )
        }),
      updateFolder: (id, changes) =>
        call('updateFolder', [id, changes], (user) => publicView(this.mutate(mustSee(user, id), changes))),

      // --- Images ---
      getAssetFile: (id) =>
        call('getAssetFile', [id], (user) => {
          const file = visible(user, id)
          return file ? publicView(file) : null
        }),
      listAssetFiles: (folderIds) =>
        call('listAssetFiles', [folderIds], (user) =>
          [...this.files.values()].filter((f) => listed(user, f) && f.parents.some((p) => folderIds.includes(p))).map(publicView),
        ),
      createAssetsFolder: (parentId, id) =>
        call('createAssetsFolder', [parentId, id], (user) => {
          mustHave(user, parentId)
          reserve(id)
          return publicView(
            this.store({
              id,
              name: ASSETS_FOLDER_NAME,
              mimeType: FOLDER_MIME_TYPE,
              parents: [parentId],
              appProperties: { [ASSETS_FOLDER_MARKER.key]: ASSETS_FOLDER_MARKER.value },
              ownerId: user.permissionId,
              createdByApp: true,
            }),
          )
        }),
      startAssetUpload: (folderId, upload) =>
        call('startAssetUpload', [folderId, upload.assetId], (user) => {
          mustHave(user, folderId)
          if (this.idCheckedAtStart) reserve(upload.id)
          const session = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fake${++this.seq}`
          this.sessions.set(session, { ownerId: user.permissionId, folderId, upload, bytes: new Uint8Array(upload.size), received: 0 })
          return session
        }),
      sendAssetChunk: async (session, chunk, start, total) => {
        const bytes = new Uint8Array(await chunk.arrayBuffer())
        return call('sendAssetChunk', [session, start, bytes.length], (user) => {
          const upload = mustHaveSession(user, session)
          if (upload.fileId || start !== upload.received || start + bytes.length > total) return progress(upload)
          if (start + bytes.length === upload.upload.size) {
            // Refused before anything of the last part is kept: sending it again later works.
            if (this.storageLimit !== null && this.usage(user.permissionId) + upload.upload.size > this.storageLimit) {
              throw new DriveApiError('storage-quota', 403, 'The user has exceeded their Drive storage quota', 'storageQuotaExceeded')
            }
            reserve(upload.upload.id)
          }
          upload.bytes.set(bytes, start)
          upload.received += bytes.length
          if (upload.received === upload.upload.size) finish(upload)
          return progress(upload)
        })
      },
      askAssetUpload: (session) => call('askAssetUpload', [session], (user) => progress(mustHaveSession(user, session))),
      downloadAsset: (fileId) =>
        call('downloadAsset', [fileId], (user) => {
          const bytes = mustSee(user, fileId).bytes ?? new Uint8Array()
          const cut = this.cutDownloads.shift()
          return new Blob([new Uint8Array(cut === undefined ? bytes : bytes.subarray(0, cut))])
        }),
      restoreAssetFile: (fileId, move) =>
        call('restoreAssetFile', [fileId, move], (user) => publicView(this.mutate(mustSee(user, fileId), { trashed: false, move }))),
      getStorageQuota: () => call('getStorageQuota', [], (user) => ({ limit: this.storageLimit, usage: this.usage(user.permissionId) })),
    }

    /** As Drive does with an ID from generateIds: 409 if it is in use, 400 if it was never given or was deleted forever. */
    function reserve(this: void, id: string) {
      if (self.files.has(id)) throw new DriveApiError('unknown', 409, 'A file already exists with the provided ID.', 'fileIdInUse')
      if (!self.reserved.has(id) || self.deletedForever.has(id)) throw new DriveApiError('unknown', 400, 'The provided file ID is not usable.', 'fileIdNotUsable')
    }
    function mustHaveSession(this: void, user: DriveUser, session: string) {
      const upload = self.sessions.get(session)
      if (!upload || upload.ownerId !== user.permissionId) throw new DriveApiError('not-found', 404, 'Upload session not found')
      return upload
    }
    function progress(this: void, upload: UploadSession): UploadProgress {
      return upload.fileId ? { done: publicView(self.mustGet(upload.fileId)) } : { received: upload.received }
    }
    function finish(this: void, upload: UploadSession) {
      const { id, assetId, sha256, mime } = upload.upload
      const file = self.store({
        id,
        name: `${assetId}.${mime.split('/')[1]}`,
        mimeType: mime,
        parents: [upload.folderId],
        appProperties: { [ASSET_ID_KEY]: assetId, [ASSET_SHA256_KEY]: sha256 },
        ownerId: upload.ownerId,
        createdByApp: true,
        bytes: upload.bytes,
      })
      upload.fileId = file.id
    }
  }

  mustGet(id: string): StoredFile {
    const file = this.files.get(id)
    if (!file) throw new Error(`no such file ${id}`)
    return file
  }

  private reparent(file: StoredFile, { from, to }: DriveMove) {
    for (let at: StoredFile | undefined = this.files.get(to); at; at = this.files.get(at.parents[0])) {
      if (at.id === file.id) throw new DriveApiError('permission', 403, 'A folder cannot be moved into its own descendant', 'cyclicMembershipsNotAllowed')
    }
    file.parents = [...file.parents.filter((p) => p !== from && p !== to), to]
  }

  private mutate(file: StoredFile, { content, move, ...metadata }: NoteFileChanges): StoredFile {
    if (move) this.reparent(file, move)
    this.clock += 1000
    Object.assign(file, metadata)
    if (content !== undefined) {
      file.content = content
      file.md5Checksum = md5(content)
    }
    file.version = String(Number(file.version ?? '0') + 1)
    file.modifiedTime = new Date(this.clock).toISOString()
    return file
  }

  private store(input: Omit<StoredFile, 'id' | 'createdTime' | 'trashed'> & Partial<StoredFile>): StoredFile {
    this.clock += 1000
    const time = new Date(this.clock).toISOString()
    const file: StoredFile = {
      id: `file${String(++this.seq).padStart(6, '0')}xyz`,
      createdTime: time,
      modifiedTime: time,
      trashed: false,
      version: '1',
      ...input,
      ...(input.content !== undefined ? { md5Checksum: md5(input.content) } : {}),
      ...(input.bytes !== undefined ? { size: String(input.bytes.length), sha256Checksum: sha256Sync(input.bytes) } : {}),
    }
    this.files.set(file.id, file)
    if (this.hideNew && file.createdByApp) this.unseen.add(file.id)
    return file
  }
}

/** Fake GoogleAuth: `authorize` signs in as `nextUser`. */
export function fakeAuth(initialUser: DriveUser | null = null) {
  let current: DriveUser | null = initialUser
  const auth = {
    capabilities: GIS_CAPABILITIES,
    nextUser: null as DriveUser | null,
    cancelNext: null as Error | null,
    authorizeCalls: [] as { loginHint?: string; selectAccount?: boolean }[],
    preload: async () => true,
    async authorize({ verify, ...options }: AuthorizeOptions = {}) {
      auth.authorizeCalls.push(options)
      if (auth.cancelNext) {
        const error = auth.cancelNext
        auth.cancelNext = null
        throw error
      }
      const next = auth.nextUser ?? current
      if (next) await verify?.(tokenFor(next))
      current = next
    },
    async getAccessToken() {
      if (!current) throw new AuthRequiredError()
      return tokenFor(current)
    },
    hasValidToken: () => current !== null,
    reportRejected(token: string, kind: 'auth' | 'scope') {
      if (current && tokenFor(current) !== token) return { stale: true as const }
      current = null
      return { stale: false as const, cause: kind === 'scope' ? ('scope' as const) : ('rejected' as const) }
    },
    session: () => null,
    subscribe: () => () => {},
    forget() {
      current = null
    },
    async signOut() {
      current = null
    },
    /** Simulates token expiry. */
    expire() {
      current = null
    },
    /** Simulates a renewed token for the given user (after re-authorization). */
    restore(user: DriveUser) {
      current = user
    },
  }
  return auth
}
