import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { findAssetReferences } from '@/features/assets/assetReferences'
import { DriveApiError } from '@/services/google/driveErrors'
import { AssetStorageError, type AssetsRepository } from '@/services/storage/assetsRepository'
import { FakeDrive } from '@/test/fakeDrive'
import { createImageDevice, type ImageDevice } from '@/test/imageHarness'
import { gif, JPEG, png, WEBP } from '@/test/images'
import { IMAGE_MAX_BYTES } from './assetLimits'
import { escapeAlt, imageBlock, imagePicker, imageReference, imagesToPaste, isFileDrag, openOriginal, storeImages } from './insertImages'

const ID = '00000000-0000-4000-8000-000000000001'
const file = (data: Uint8Array<ArrayBuffer>, name: string, type = 'image/png') => new File([data], name, { type })

afterEach(() => vi.restoreAllMocks())

describe('storing the images', () => {
  it('PNG, JPEG, WebP and GIF, in the order given, each once', async () => {
    const device = await createImageDevice(new FakeDrive(), null)
    onTestFinished(() => device.close())
    const files = [file(png(), 'a.png'), file(JPEG, 'b.jpg', 'image/jpeg'), file(WEBP.lossy, 'c.webp', 'image/webp'), file(gif(), 'd.gif', 'image/gif')]
    const { assets, refused } = await storeImages(files, { repository: device.assets })
    expect(refused).toEqual([])
    expect(assets.map((a) => a.mime)).toEqual(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    expect(assets.map((a) => a.originalName)).toEqual(['a.png', 'b.jpg', 'c.webp', 'd.gif'])
    expect(await device.db.assets.count()).toBe(4)
  })

  it('the very same image is reused: no second copy, here or in Drive', async () => {
    const device = await createImageDevice(new FakeDrive(), null)
    onTestFinished(() => device.close())
    const first = await storeImages([file(png(3, 2, 7), 'praia.png')], { repository: device.assets })
    const again = await storeImages([file(png(3, 2, 7), 'praia (1).png'), file(png(3, 2, 7), 'copia.png')], { repository: device.assets })
    expect(again.assets.map((a) => a.id)).toEqual([first.assets[0].id, first.assets[0].id])
    expect(await device.db.assets.count()).toBe(1)
  })

  it('each file refused for its own reason, with its name, and the others stored', async () => {
    const device = await createImageDevice(new FakeDrive(), null)
    onTestFinished(() => device.close())
    const files = [
      new File(['%PDF-1.4'], 'contrato.pdf', { type: 'application/pdf' }),
      file(png(), 'boa.png'),
      new File([new Uint8Array(IMAGE_MAX_BYTES + 1)], 'enorme.png', { type: 'image/png' }),
      file(png().subarray(0, 40), 'quebrada.png'),
      new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'logo.svg', { type: 'image/svg+xml' }),
      new File([new Uint8Array(0)], 'vazia.png', { type: 'image/png' }),
    ]
    const { assets, refused } = await storeImages(files, { repository: device.assets })
    expect(assets.map((a) => a.originalName)).toEqual(['boa.png'])
    expect(refused.map((r) => r.name)).toEqual(['contrato.pdf', 'enorme.png', 'quebrada.png', 'logo.svg', 'vazia.png'])
    for (const { message } of refused) {
      expect(message).toMatch(/^[A-ZÀ-Ú]/)
      expect(message).not.toMatch(/error|undefined|exception|IndexedDB|Blob/i)
    }
    expect(new Set(refused.map((r) => r.message)).size).toBe(5)
  })

  it('a video is not even read', async () => {
    const video = new File([new Uint8Array(32)], 'filme.mp4', { type: 'video/mp4' })
    const read = vi.spyOn(video, 'arrayBuffer')
    const { refused } = await storeImages([video], { repository: { create: vi.fn() } })
    expect(refused).toHaveLength(1)
    expect(read).not.toHaveBeenCalled()
  })

  it('no room on the device, or a failure to save: said plainly, nothing thrown', async () => {
    const quota = { create: vi.fn().mockRejectedValue(new AssetStorageError('quota', new Error('QuotaExceededError'))) }
    const failed = { create: vi.fn().mockRejectedValue(new AssetStorageError('failed', new Error('AbortError'))) }
    const odd = { create: vi.fn().mockRejectedValue(new TypeError('???')) }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await storeImages([file(png(), 'a.png')], { repository: quota })).refused[0].message).toBe('Não há espaço neste dispositivo para guardar a imagem.')
    expect((await storeImages([file(png(), 'a.png')], { repository: failed })).refused[0].message).toBe('Não foi possível guardar a imagem neste dispositivo.')
    expect((await storeImages([file(png(), 'a.png')], { repository: odd })).refused[0].message).toBe('Não foi possível guardar a imagem neste dispositivo.')
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it('a pasted image has no name', async () => {
    const { refused } = await storeImages([new Blob(['x'], { type: 'image/png' })], { repository: { create: vi.fn() } })
    expect(refused[0].name).toBeNull()
  })

  it('stops before the next image once cancelled (another note was opened)', async () => {
    let stop = false
    const create = vi.fn(async (image) => {
      stop = true
      return { id: ID, ...image } as never
    }) as unknown as AssetsRepository['create']
    const { assets, refused } = await storeImages([file(png(), 'a.png'), file(png(3, 2, 1), 'b.png')], { repository: { create }, cancelled: () => stop })
    expect(assets).toHaveLength(1)
    expect(refused).toEqual([])
    expect(create).toHaveBeenCalledTimes(1)
  })
})

describe('the reference', () => {
  it('read back as the same image and description', () => {
    for (const alt of ['', 'Praia', 'colchetes [1] e \\ barra', 'duas\nlinhas  ', '![](x)']) {
      const [ref] = findAssetReferences(imageReference(ID, alt))
      expect(ref.assetId).toBe(ID)
      expect(ref.alt).toBe(alt.replace(/\s*\n\s*/g, ' ').trim())
    }
    expect(escapeAlt(' a\r\n b ')).toBe('a b')
  })

  it('on a line of its own, adding only the line breaks that are missing', () => {
    const r = (n: number) => imageReference(`00000000-0000-4000-8000-00000000000${n}`)
    expect(imageBlock('', 0, 0, [ID])).toBe(imageReference(ID))
    expect(imageBlock('antes depois', 6, 6, [ID])).toBe(`\n${imageReference(ID)}\n`)
    expect(imageBlock('antes\ndepois', 6, 6, [ID])).toBe(`${imageReference(ID)}\n`)
    expect(imageBlock('antes\n', 6, 6, [ID])).toBe(imageReference(ID))
    expect(imageBlock('antes\n\ndepois', 6, 6, [ID])).toBe(imageReference(ID))
    expect(imageBlock('antes', 5, 5, [ID])).toBe(`\n${imageReference(ID)}`)
    // Several: one per line. A selection is replaced.
    expect(imageBlock('a [sel] b', 2, 7, [ID, ID.replace(/1$/, '2')])).toBe(`\n${r(1)}\n${r(2)}\n`)
  })
})

describe('what the browser hands over', () => {
  const data = (text: string, files: File[], types = files.length ? ['Files'] : []) =>
    ({ getData: (t: string) => (t === 'text/plain' ? text : ''), files, types }) as unknown as DataTransfer
  it('a paste is images only when there is no text', () => {
    const image = new File(['x'], 'image.png', { type: 'image/png' })
    expect(imagesToPaste(data('', [image]))).toEqual([image])
    expect(imagesToPaste(data('Célula A1', [image]))).toEqual([])
    expect(imagesToPaste(data('texto', []))).toEqual([])
    expect(imagesToPaste(data('', [new File(['x'], 'a.txt', { type: 'text/plain' })]))).toEqual([])
    expect(imagesToPaste(null)).toEqual([])
  })

  it('a drag of files, not of text', () => {
    expect(isFileDrag(data('', [], ['Files']))).toBe(true)
    expect(isFileDrag(data('', [], ['text/plain', 'text/html']))).toBe(false)
    expect(isFileDrag(null)).toBe(false)
  })

  it('the menus open the picker of whoever shows the editor', () => {
    const open = vi.fn()
    const stop = imagePicker.subscribe(open)
    imagePicker.open()
    stop()
    imagePicker.open()
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('the original opens in a new tab, from this device only', async () => {
    vi.useFakeTimers()
    const blob = new Blob(['x'], { type: 'image/png' })
    const open = vi.fn()
    vi.stubGlobal('window', { open })
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x')
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    expect(await openOriginal(ID, { getBlob: async () => blob })).toBe(true)
    expect(created).toHaveBeenCalledWith(blob)
    expect(open).toHaveBeenCalledWith('blob:x', '_blank', 'noopener')
    vi.advanceTimersByTime(60_000)
    expect(revoked).toHaveBeenCalledWith('blob:x')
    expect(await openOriginal(ID, { getBlob: async () => undefined })).toBe(false)
    expect(open).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
})

describe('then, the sync of images', () => {
  let drive: FakeDrive
  let device: ImageDevice
  beforeEach(async () => {
    drive = new FakeDrive()
    device = await createImageDevice(drive, drive.addUser('alice'))
    await device.prepareFolder()
  })
  afterEach(() => device.close())

  it('finds the inserted reference by itself and sends the image to Drive, once', async () => {
    const note = await device.notes.create({ format: 'markdown', content: 'Viagem\nfim', accountId: device.accountId })
    const { assets } = await storeImages([file(png(), 'praia.png')], { repository: device.assets })
    const content = await device.note(note.id).then((n) => n!.content)
    await device.notes.updateContent(note.id, content.slice(0, 7) + imageBlock(content, 7, 7, [assets[0].id]) + content.slice(7))
    expect((await device.note(note.id))!.content).toBe(`Viagem\n${imageReference(assets[0].id)}\nfim`)
    expect(await device.syncImages()).toMatchObject({ status: 'ok', uploaded: 1, failed: 0 })
    expect(await device.record(assets[0].id)).toMatchObject({ status: 'synced' })
    // The same image again, in another note: nothing more to send.
    const again = await storeImages([file(png(), 'praia (1).png')], { repository: device.assets })
    expect(again.assets[0].id).toBe(assets[0].id)
    await device.noteWith(again.assets[0].id)
    expect(await device.syncImages()).toMatchObject({ uploaded: 0, failed: 0 })
    expect(drive.assetFiles('alice')).toHaveLength(1)
  })

  it('offline: stored and referred to here; sent once back online', async () => {
    const { assets, refused } = await storeImages([file(png(), 'praia.png')], { repository: device.assets })
    expect(refused).toEqual([])
    await device.noteWith(assets[0].id)
    drive.failNext('generateIds', new DriveApiError('network', 0, 'offline'))
    expect(await device.syncImages()).toMatchObject({ status: 'offline' })
    expect(await device.record(assets[0].id)).toMatchObject({ status: 'pending' })
    expect(await device.assets.getBlob(assets[0].id)).toBeDefined()
    await device.expireImageBackoff()
    expect(await device.syncImages()).toMatchObject({ status: 'ok', uploaded: 1 })
  })
})
