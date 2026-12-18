import { describe, expect, it, vi } from 'vitest'
import { createDriveClient, DRIVE_API } from './driveClient'
import { AuthRequiredError, DriveApiError } from './driveErrors'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function setup(...responses: (Response | Error)[]) {
  const fetchMock = vi.fn<typeof fetch>()
  for (const r of responses) {
    if (r instanceof Error) fetchMock.mockRejectedValueOnce(r)
    else fetchMock.mockResolvedValueOnce(r)
  }
  const client = createDriveClient({ getAccessToken: async () => 'tok', fetch: fetchMock })
  const url = (i = 0) => new URL(String(fetchMock.mock.calls[i][0]))
  return { client, fetchMock, url }
}

describe('queries stay inside the DrivePad scope', () => {
  it('searches only for marked, non-trashed folders', async () => {
    const { client, url, fetchMock } = setup(json({ files: [] }))
    await client.findAppFolders()
    const q = url().searchParams.get('q')!
    expect(q).toContain("mimeType = 'application/vnd.google-apps.folder'")
    expect(q).toContain("appProperties has { key='drivepad' and value='app-folder' }")
    expect(q).toContain('trashed = false')
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer tok' })
  })

  it('lists files only with the folder ID as parent filter', async () => {
    const { client, url } = setup(json({ files: [] }))
    await client.listChildren('folderABC123xyz')
    expect(url().searchParams.get('q')).toBe("'folderABC123xyz' in parents and trashed = false")
    expect(url().searchParams.get('fields')).toContain('incompleteSearch')
  })

  it('rejects malformed IDs before any request (no query injection)', async () => {
    const { client, fetchMock } = setup()
    await expect(client.listChildren("x' or trashed = true or '")).rejects.toBeInstanceOf(DriveApiError)
    await expect(client.getFile('../about')).rejects.toBeInstanceOf(DriveApiError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('creates the folder with name, folder MIME type and private marker', async () => {
    const { client, fetchMock } = setup(json({ id: 'newFolder12345' }))
    await client.createAppFolder()
    const [input, init] = fetchMock.mock.calls[0]
    expect(String(input)).toMatch(new RegExp(`^${DRIVE_API}/files\\?`))
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'DrivePad',
      mimeType: 'application/vnd.google-apps.folder',
      appProperties: { drivepad: 'app-folder' },
    })
  })

  it('follows pagination', async () => {
    const { client, url } = setup(
      json({ files: [{ id: 'a' }], nextPageToken: 'p2' }),
      json({ files: [{ id: 'b' }] }),
    )
    expect((await client.findAppFolders()).map((f) => f.id)).toEqual(['a', 'b'])
    expect(url(1).searchParams.get('pageToken')).toBe('p2')
  })
})

describe('listings are complete or fail', () => {
  it('an empty first page is not an empty folder', async () => {
    const { client } = setup(json({ files: [], nextPageToken: 'p2' }), json({ files: [{ id: 'b' }] }))
    expect((await client.listChildren('folderABC123xyz')).map((f) => f.id)).toEqual(['b'])
  })

  it.each([
    ['a search Drive did not finish', { files: [], incompleteSearch: true }],
    ['an answer without the list', {}],
    ['an empty answer', null],
  ])('%s is an error, not an empty list', async (_, body) => {
    const { client } = setup(json(body))
    await expect(client.listChildren('folderABC123xyz')).rejects.toBeInstanceOf(DriveApiError)
  })

  it('a failure in the second page discards the first', async () => {
    const { client } = setup(json({ files: [{ id: 'a' }], nextPageToken: 'p2' }), new Error('offline'))
    await expect(client.listSubfolders()).rejects.toMatchObject({ kind: 'network' })
  })

  it('letting go of a folder changes only its private marker: no trash, no parents, no name', async () => {
    const { client, fetchMock, url } = setup(json({ id: 'folderABC123xyz' }))
    await client.releaseFolder('folderABC123xyz')
    expect(fetchMock.mock.calls[0][1]?.method).toBe('PATCH')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ appProperties: { drivepad: 'released' } })
    expect([...url().searchParams.keys()]).toEqual(['fields'])
  })
})

describe('note files', () => {
  const noteId = '0f8fad5b-d9cb-469f-a165-70867728950e'

  it('lists the folder including trashed files (to see remote deletions)', async () => {
    const { client, url } = setup(json({ files: [] }))
    await client.listFolderFiles(['folderABC123xyz'])
    expect(url().searchParams.get('q')).toBe("'folderABC123xyz' in parents")
    expect(url().searchParams.get('fields')).toContain('md5Checksum')
    expect(url().searchParams.get('fields')).toContain('version')
  })

  it('finds a note file by its private note ID, inside the folder only', async () => {
    const { client, url } = setup(json({ files: [] }))
    expect(await client.findNoteFile('folderABC123xyz', noteId)).toBeNull()
    expect(url().searchParams.get('q')).toBe(
      `'folderABC123xyz' in parents and appProperties has { key='drivepadNoteId' and value='${noteId}' }`,
    )
  })

  it('rejects a malformed note ID (no query injection)', async () => {
    const { client, fetchMock } = setup()
    await expect(client.findNoteFile('folderABC123xyz', "x' or '1'='1")).rejects.toBeInstanceOf(DriveApiError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('creates the .txt with a multipart upload into the folder, tagged with the note ID', async () => {
    const { client, fetchMock } = setup(json({ id: 'newFile1234567' }))
    await client.createNoteFile('folderABC123xyz', { noteId, name: 'Compras.txt', content: 'pão\nleite ✓' })
    const [input, init] = fetchMock.mock.calls[0]
    const u = new URL(String(input))
    expect(u.origin + u.pathname).toBe('https://www.googleapis.com/upload/drive/v3/files')
    expect(u.searchParams.get('uploadType')).toBe('multipart')
    const contentType = (init!.headers as Record<string, string>)['Content-Type']
    expect(contentType).toMatch(/^multipart\/related; boundary=/)
    const body = await (init!.body as Blob).text()
    expect(body).toContain('"parents":["folderABC123xyz"]')
    expect(body).toContain(`"appProperties":{"drivepadNoteId":"${noteId}"}`)
    expect(body).toContain('"mimeType":"text/plain"')
    expect(body).toContain('pão\nleite ✓')
  })

  it('creates with an ID asked for beforehand, so that repeating it cannot make a second file', async () => {
    const { client, fetchMock, url } = setup(json({ ids: ['reservedId0001', 'reservedId0002'] }), json({ id: 'reservedId0001' }), json({ error: { code: 409, message: 'in use' } }, 409))
    const [id] = await client.generateIds(2)
    expect(url().pathname).toBe('/drive/v3/files/generateIds')
    expect(url().searchParams.get('count')).toBe('2')
    const note = { noteId, name: 'Compras.txt', content: 'pão', id }
    await client.createNoteFile('folderABC123xyz', note)
    expect(await (fetchMock.mock.calls[1][1]!.body as Blob).text()).toContain('"id":"reservedId0001"')
    await expect(client.createNoteFile('folderABC123xyz', note)).rejects.toMatchObject({ status: 409, retryable: false })
  })

  it('sends Markdown as text/markdown, with the source exactly as it is, when creating and when updating', async () => {
    const content = '# Título\r\n\r\n- [ ] <b>pão</b> \\*\r\n'
    const create = setup(json({ id: 'newFile1234567' }))
    await create.client.createNoteFile('folderABC123xyz', { noteId, name: 'Compras.md', mimeType: 'text/markdown', content })
    const update = setup(json({ id: 'file1234567890' }))
    await update.client.updateNoteFile('file1234567890', { mimeType: 'text/markdown', content })
    for (const { fetchMock } of [create, update]) {
      const body = await (fetchMock.mock.calls[0][1]!.body as Blob).text()
      expect(body).toContain('"mimeType":"text/markdown"')
      expect(body).toContain(`Content-Type: text/markdown; charset=UTF-8\r\n\r\n${content}\r\n--`)
    }
  })

  it('updates metadata only through the metadata endpoint', async () => {
    const { client, fetchMock } = setup(json({ id: 'file1234567890' }))
    await client.updateNoteFile('file1234567890', { name: 'Novo.txt', trashed: false })
    const [input, init] = fetchMock.mock.calls[0]
    expect(String(input)).toMatch(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/file1234567890\?/)
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'Novo.txt', trashed: false })
  })

  it('updates content through the upload endpoint', async () => {
    const { client, fetchMock } = setup(json({ id: 'file1234567890' }))
    await client.updateNoteFile('file1234567890', { content: 'novo texto' })
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\/file1234567890\?uploadType=multipart/)
  })

  it('downloads content as UTF-8', async () => {
    const { client, url } = setup(new Response(new TextEncoder().encode('ação ✓')))
    expect(await client.downloadContent('file1234567890')).toBe('ação ✓')
    expect(url().searchParams.get('alt')).toBe('media')
  })

  it('moves a file between folders with addParents/removeParents', async () => {
    const { client, url } = setup(json({ id: 'file1234567890' }))
    await client.moveFile('file1234567890', 'fromFolder12345', 'toFolder123456')
    expect(url().searchParams.get('addParents')).toBe('toFolder123456')
    expect(url().searchParams.get('removeParents')).toBe('fromFolder12345')
  })
})

describe('folders inside DrivePad', () => {
  const FOLDER_UUID = '11111111-2222-4333-8444-555555555555'
  const marker = { drivepad: 'folder', drivepadFolderId: FOLDER_UUID }

  it('lists every folder by its private marker, in one search, trashed ones included', async () => {
    const { client, url, fetchMock } = setup(json({ files: [] }))
    await client.listSubfolders()
    const q = url().searchParams.get('q')!
    expect(q).toContain("appProperties has { key='drivepad' and value='folder' }")
    expect(q).not.toContain('trashed')
    expect(url().searchParams.get('fields')).toContain('explicitlyTrashed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('creates a real Drive folder, in its parent, tagged with the local ID', async () => {
    const { client, fetchMock } = setup(json({ id: 'newFolder12345' }))
    await client.createSubfolder('parentFolder1', { folderId: FOLDER_UUID, name: 'Bíblia' })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body))).toEqual({
      name: 'Bíblia',
      mimeType: 'application/vnd.google-apps.folder',
      parents: ['parentFolder1'],
      appProperties: marker,
    })
  })

  it('renames and moves a folder in one metadata request', async () => {
    const { client, url, fetchMock } = setup(json({ id: 'folder12345678' }))
    await client.updateFolder('folder12345678', { name: 'Novo', move: { from: 'fromFolder12345', to: 'toFolder123456' } })
    expect(url().pathname).toBe('/drive/v3/files/folder12345678')
    expect(url().searchParams.get('addParents')).toBe('toFolder123456')
    expect(url().searchParams.get('removeParents')).toBe('fromFolder12345')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body))).toEqual({ name: 'Novo' })
  })

  it('moving a note never goes through the upload endpoint, and edit + move is a single request', async () => {
    const move = { from: 'fromFolder12345', to: 'toFolder123456' }
    const { client, url, fetchMock } = setup(json({ id: 'file1234567890' }), json({ id: 'file1234567890' }))
    await client.updateNoteFile('file1234567890', { move })
    expect(url(0).pathname).not.toContain('upload')
    expect(String(fetchMock.mock.calls[0][1]!.body)).toBe('{}')
    await client.updateNoteFile('file1234567890', { move, content: 'x' })
    expect(url(1).pathname).toContain('/upload/')
    expect(url(1).searchParams.get('addParents')).toBe('toFolder123456')
  })

  it('lists many folders in groups, and a file seen in two of them only once', async () => {
    const ids = Array.from({ length: 95 }, (_, i) => `folderNumber${i}`)
    const { client, url, fetchMock } = setup(
      json({ files: [{ id: 'same', version: '1' }, { id: 'a' }] }),
      json({ files: [{ id: 'same', version: '2' }] }),
      json({ files: [{ id: 'b' }] }),
    )
    const files = await client.listFolderFiles(ids)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(url(0).searchParams.get('q')).toMatch(/^'folderNumber0' in parents or 'folderNumber1' in parents/)
    expect(url(2).searchParams.get('q')!.split(' or ')).toHaveLength(15)
    expect(files).toEqual([{ id: 'same', version: '2' }, { id: 'a' }, { id: 'b' }])
  })

  it('rejects malformed folder IDs (no query injection)', async () => {
    const { client, fetchMock } = setup()
    expect(() => client.findSubfolders("x' or trashed")).toThrow(DriveApiError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('error mapping', () => {
  it.each([
    [401, 'authError', 'auth'],
    [403, 'insufficientPermissions', 'permission'],
    [403, 'userRateLimitExceeded', 'rate-limit'],
    [429, null, 'rate-limit'],
    [503, 'backendError', 'server'],
  ])('%i %s → %s', async (status, reason, kind) => {
    const { client } = setup(json({ error: { message: 'x', errors: reason ? [{ reason }] : [] } }, status))
    await expect(client.findAppFolders()).rejects.toMatchObject({ kind, status })
  })

  it('getFile returns null for 404', async () => {
    const { client } = setup(json({ error: { message: 'File not found' } }, 404))
    expect(await client.getFile('missingFile123')).toBeNull()
  })

  it('a fetch failure is a retryable network error', async () => {
    const { client } = setup(new TypeError('Failed to fetch'))
    const error = await client.getUser().catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'network', retryable: true })
  })

  it('no token: no request is sent', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const client = createDriveClient({
      getAccessToken: async () => {
        throw new AuthRequiredError()
      },
      fetch: fetchMock,
    })
    await expect(client.findAppFolders()).rejects.toBeInstanceOf(AuthRequiredError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('403 and auth classification', () => {
  const body = (reason: string | null, message = 'x', details: { reason: string }[] = []) => ({
    error: { message, errors: reason ? [{ reason }] : [], details },
  })

  it.each([
    ['scope (Google detail)', 403, body('insufficientPermissions', 'Insufficient Permission', [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }]), 'scope', false],
    ['scope (message)', 403, body('insufficientPermissions', 'Request had insufficient authentication scopes.'), 'scope', false],
    ['file permission', 403, body('insufficientFilePermissions', 'The user does not have sufficient permissions for this file.'), 'permission', false],
    ['app not authorized to file', 403, body('appNotAuthorizedToFile'), 'permission', false],
    ['daily project quota', 403, body('dailyLimitExceeded'), 'rate-limit', true],
    ['project quota', 403, body('quotaExceeded'), 'rate-limit', true],
    ['rate limit', 403, body('rateLimitExceeded'), 'rate-limit', true],
    ['storage full', 403, body('storageQuotaExceeded', 'The user has exceeded their Drive storage quota'), 'storage-quota', true],
    ['server', 500, body('backendError'), 'server', true],
    ['timeout', 408, body(null), 'server', true],
  ] as const)('%s → %s', async (_label, status, errorBody, kind, retryable) => {
    const { client } = setup(json(errorBody, status))
    await expect(client.findAppFolders()).rejects.toMatchObject({ kind, retryable })
  })
})

describe('token rejected by Google', () => {
  function withHook(outcomes: ({ stale: true } | { stale: false; cause: 'expired' | 'rejected' | 'scope' })[], ...responses: Response[]) {
    const fetchMock = vi.fn<typeof fetch>()
    for (const r of responses) fetchMock.mockResolvedValueOnce(r)
    const tokens = ['tok-1', 'tok-2']
    const onTokenRejected = vi.fn((..._args: unknown[]) => outcomes.shift()!)
    const client = createDriveClient({ getAccessToken: async () => tokens.shift() ?? 'tok-x', onTokenRejected, fetch: fetchMock })
    return { client, fetchMock, onTokenRejected }
  }
  const unauthorized = () => json({ error: { message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } }, 401)

  it('a 401 is reported with the token used; the cause comes from the auth layer', async () => {
    const { client, onTokenRejected } = withHook([{ stale: false, cause: 'expired' }], unauthorized())
    await expect(client.getUser()).rejects.toMatchObject({ kind: 'auth', authCause: 'expired', reason: 'authError' })
    expect(onTokenRejected).toHaveBeenCalledWith('tok-1', 'auth', { httpStatus: 401, apiReason: 'authError' })
  })

  it('a stale token (renewed meanwhile) is retried once with the new one', async () => {
    const { client, fetchMock } = withHook([{ stale: true }], unauthorized(), json({ user: { permissionId: 'p' } }))
    expect(await client.getUser()).toEqual({ permissionId: 'p' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer tok-2' })
  })

  it('never retries more than once', async () => {
    const { client, fetchMock } = withHook([{ stale: true }, { stale: true }], unauthorized(), unauthorized())
    await expect(client.getUser()).rejects.toMatchObject({ kind: 'auth' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('network, permission, quota and server errors never touch the token', async () => {
    const { client, onTokenRejected } = withHook(
      [],
      json({ error: { message: 'no', errors: [{ reason: 'insufficientFilePermissions' }] } }, 403),
      json({ error: { message: 'full', errors: [{ reason: 'storageQuotaExceeded' }] } }, 403),
      json({ error: { message: 'down' } }, 503),
    )
    await expect(client.getUser()).rejects.toMatchObject({ kind: 'permission' })
    await expect(client.getUser()).rejects.toMatchObject({ kind: 'storage-quota' })
    await expect(client.getUser()).rejects.toMatchObject({ kind: 'server' })
    expect(onTokenRejected).not.toHaveBeenCalled()
  })
})
