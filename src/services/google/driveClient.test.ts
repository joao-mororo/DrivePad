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
    await client.listChildren('folderABC123xyz', { pageSize: 1 })
    expect(url().searchParams.get('q')).toBe("'folderABC123xyz' in parents and trashed = false")
    expect(url().searchParams.get('pageSize')).toBe('1')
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

describe('note files', () => {
  const noteId = '0f8fad5b-d9cb-469f-a165-70867728950e'

  it('lists the folder including trashed files (to see remote deletions)', async () => {
    const { client, url } = setup(json({ files: [] }))
    await client.listFolderFiles('folderABC123xyz')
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
