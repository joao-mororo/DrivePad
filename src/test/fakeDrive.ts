import type { DriveApi, NoteFileChanges } from '@/services/google/driveClient'
import {
  APP_FOLDER_MARKER,
  APP_FOLDER_NAME,
  FOLDER_MIME_TYPE,
  NOTE_ID_KEY,
  NOTE_MIME_TYPE,
} from '@/services/google/driveClient'
import { AuthRequiredError, DriveApiError } from '@/services/google/driveErrors'
import type { AuthorizeOptions } from '@/services/google/googleAuth'
import type { DriveFile, DriveUser } from '@/types/google'
import { md5 } from '@/utils/md5'

interface StoredFile extends DriveFile {
  ownerId: string
  parents: string[]
  /** drive.file semantics: the app only sees files it created. */
  createdByApp: boolean
  content?: string
}

type Method = keyof DriveApi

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
  private failures: { method: Method; error: Error; afterApply: boolean }[] = []
  /** Runs while a request is "in flight", before Drive applies it (to simulate concurrent local edits). */
  onCall: ((method: Method) => void | Promise<void>) | null = null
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
   */
  failNext(method: Method, error: Error, { afterApply = false } = {}) {
    this.failures.push({ method, error, afterApply })
  }

  appFolders(ownerId: string, { includeTrashed = false } = {}): StoredFile[] {
    return [...this.files.values()].filter(
      (f) =>
        f.ownerId === ownerId &&
        f.createdByApp &&
        f.mimeType === FOLDER_MIME_TYPE &&
        f.appProperties?.[APP_FOLDER_MARKER.key] === APP_FOLDER_MARKER.value &&
        (includeTrashed || !f.trashed),
    )
  }

  /** Note files of a user (optionally in one folder), trashed ones excluded unless asked. */
  noteFiles(ownerId: string, { folderId, includeTrashed = false }: { folderId?: string; includeTrashed?: boolean } = {}) {
    return [...this.files.values()].filter(
      (f) =>
        f.ownerId === ownerId &&
        f.appProperties?.[NOTE_ID_KEY] &&
        (!folderId || f.parents.includes(folderId)) &&
        (includeTrashed || !f.trashed),
    )
  }

  noteFile(noteId: string): StoredFile | undefined {
    return [...this.files.values()].find((f) => f.appProperties?.[NOTE_ID_KEY] === noteId && !f.trashed)
  }

  count(method: Method, userId?: string): number {
    return this.calls.filter((c) => c.method === method && (!userId || c.userId === userId)).length
  }

  // --- Changes made by the user directly in Google Drive (web UI, another app) ---

  userEdit(fileId: string, changes: { content?: string; name?: string }) {
    this.mutate(this.mustGet(fileId), changes)
  }

  /** Trashing a folder trashes everything inside it, as in Drive. */
  userTrash(fileId: string) {
    const file = this.mustGet(fileId)
    this.mutate(file, { trashed: true })
    if (file.mimeType === FOLDER_MIME_TYPE) {
      for (const child of this.files.values()) if (child.parents.includes(fileId)) this.mutate(child, { trashed: true })
    }
  }

  /** Permanently deletes (emptied trash). */
  userDeleteForever(fileId: string) {
    this.files.delete(fileId)
  }

  userMove(fileId: string, newParent: string) {
    this.mustGet(fileId).parents = [newParent]
  }

  /** Who a token belongs to (for accountService's `identify`). */
  identify = (token: string) => this.client(async () => token).getUser()

  /** A Drive client acting as whoever owns the token returned by `getAccessToken`. */
  client(getAccessToken: () => Promise<string>): DriveApi {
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
        if (failure.afterApply) fn(user)
        throw failure.error
      }
      return fn(user)
    }
    const visible = (user: DriveUser, id: string) => {
      const file = this.files.get(id)
      return file && file.ownerId === user.permissionId && file.createdByApp ? file : undefined
    }
    const mustSee = (user: DriveUser, id: string) => {
      const file = visible(user, id)
      if (!file) throw new DriveApiError('not-found', 404, `File not found: ${id}`)
      return file
    }
    const publicView = (file: StoredFile): DriveFile => {
      // Strip fake-only fields; what remains is what Drive's API returns.
      const { ownerId: _ownerId, createdByApp: _createdByApp, content: _content, appProperties, parents, ...rest } = file
      return {
        ...rest,
        parents: [...parents],
        ...(appProperties ? { appProperties: { ...appProperties } } : {}),
      }
    }

    return {
      getUser: () => call('getUser', [], (user) => ({ ...user })),
      findAppFolders: () => call('findAppFolders', [], (user) => this.appFolders(user.permissionId).map(publicView)),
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
      listChildren: (folderId, options) =>
        call('listChildren', [folderId, options], (user) =>
          [...this.files.values()]
            .filter((f) => visible(user, f.id) && !f.trashed && f.parents.includes(folderId))
            .slice(0, options?.pageSize ?? Infinity)
            .map(publicView),
        ),
      trash: (id) =>
        call('trash', [id], (user) => {
          this.mutate(mustSee(user, id), { trashed: true })
        }),
      listFolderFiles: (folderId) =>
        call('listFolderFiles', [folderId], (user) =>
          [...this.files.values()].filter((f) => visible(user, f.id) && f.parents.includes(folderId)).map(publicView),
        ),
      findNoteFile: (folderId, noteId) =>
        call('findNoteFile', [folderId, noteId], (user) => {
          const matches = [...this.files.values()].filter(
            (f) => visible(user, f.id) && f.parents.includes(folderId) && f.appProperties?.[NOTE_ID_KEY] === noteId,
          )
          const file = matches.find((f) => !f.trashed) ?? matches[0]
          return file ? publicView(file) : null
        }),
      createNoteFile: (folderId, { noteId, name, content, mimeType = NOTE_MIME_TYPE }) =>
        call('createNoteFile', [folderId, noteId, name], (user) => {
          mustSee(user, folderId)
          return publicView(
            this.store({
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
          const file = mustSee(user, fileId)
          file.parents = [...file.parents.filter((p) => p !== from), to]
          return publicView(this.mutate(file, {}))
        }),
    }
  }

  private mustGet(id: string): StoredFile {
    const file = this.files.get(id)
    if (!file) throw new Error(`no such file ${id}`)
    return file
  }

  private mutate(file: StoredFile, { content, ...metadata }: NoteFileChanges): StoredFile {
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
    }
    this.files.set(file.id, file)
    return file
  }
}

/** Fake GoogleAuth: `authorize` signs in as `nextUser`. */
export function fakeAuth(initialUser: DriveUser | null = null) {
  let current: DriveUser | null = initialUser
  const auth = {
    nextUser: null as DriveUser | null,
    cancelNext: null as Error | null,
    authorizeCalls: [] as { loginHint?: string; selectAccount?: boolean }[],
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
