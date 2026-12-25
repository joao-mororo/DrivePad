import { unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateImage } from '@/features/assets/validateImage'
import { createAssetsRepository, type AssetsRepository } from '@/services/storage/assetsRepository'
import { FakeDrive } from '@/test/fakeDrive'
import { fileOf, JPEG, png, WEBP } from '@/test/images'
import { createDevice, type Device } from '@/test/syncHarness'
import { MISSING_REPORT, packFolderZip, planFolderZip, safeName, type ZipPlan, type ZipSources } from './folderZip'

/**
 * A folder as a ZIP, from what is stored on a simulated device (its own IndexedDB). The ZIP is opened again with
 * fflate to see exactly what someone who downloads it gets.
 */

let drive: FakeDrive
let device: Device
let assets: AssetsRepository
let sources: ZipSources
beforeEach(async () => {
  drive = new FakeDrive()
  device = await createDevice(drive, drive.addUser('alice'))
  assets = createAssetsRepository(device.db, device.now)
  sources = { folders: device.folders, notes: device.notes, assets }
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await device.close()
})

const note = (title: string, content: string, folderId: string | null, more: { format?: 'markdown' | 'text'; newFileExtension?: string } = {}) =>
  device.notes.create({ title, content, folderId, ...more })
const image = async (data: Uint8Array<ArrayBuffer>, name: string) => (await assets.create(await validateImage(fileOf(data, name)))).id
const ref = (id: string, alt = 'foto', rest = '') => `![${alt}](drivepad-asset:${id}${rest})`

async function zipOf(folderId: string, options: Parameters<typeof packFolderZip>[1] = {}) {
  const plan = (await planFolderZip(folderId, sources))!
  const blob = await packFolderZip(plan, options)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const files = unzipSync(bytes)
  return { plan, blob, bytes, files, names: Object.keys(files).sort(), text: (path: string) => new TextDecoder().decode(files[path]) }
}
/** Everything the device has stored, table by table. */
const everything = async () => Object.fromEntries(await Promise.all(device.db.tables.map(async (t) => [t.name, await t.toArray()] as const)))

describe('what goes in the ZIP', () => {
  it('1. a folder without subfolders: its notes, as they are, inside a folder with its name', async () => {
    const docs = await device.folder('Documentos')
    await note('Anotação 1', '# Um\n\n- [ ] item', docs)
    await note('Anotação 2', 'dois', docs)
    await note('Fora', 'não vai', null)

    const { plan, blob, names, text } = await zipOf(docs)
    expect(plan.fileName).toBe('DrivePad-Documentos.zip')
    expect(blob.type).toBe('application/zip')
    expect(names).toEqual(['Documentos/', 'Documentos/Anotação 1.md', 'Documentos/Anotação 2.md'])
    expect(text('Documentos/Anotação 1.md')).toBe('# Um\n\n- [ ] item')
    expect(text('Documentos/Anotação 2.md')).toBe('dois')
  })

  it('2. the whole hierarchy below it, empty folders included, and nothing from beside or above it', async () => {
    const root = await device.folder('Raiz')
    const docs = await device.folder('Documentos', root)
    const projects = await device.folder('Projetos', docs)
    const old = await device.folder('Antigos', projects)
    await device.folder('Vazia', docs)
    const gone = await device.folder('Excluída', docs)
    const beside = await device.folder('Ao lado', root)
    await note('Raiz', 'acima', root)
    await note('Anotação 1', 'a', docs)
    await note('Projeto A', 'pa', projects)
    await note('Projeto B', 'pb', projects)
    await note('Velho', 'v', old)
    await note('Vizinha', 'x', beside)
    const removed = await note('Removida', 'r', docs)
    await device.notes.remove(removed.id)
    await device.folders.remove(gone)

    const { names, text } = await zipOf(docs)
    expect(names).toEqual([
      'Documentos/',
      'Documentos/Anotação 1.md',
      'Documentos/Projetos/',
      'Documentos/Projetos/Antigos/',
      'Documentos/Projetos/Antigos/Velho.md',
      'Documentos/Projetos/Projeto A.md',
      'Documentos/Projetos/Projeto B.md',
      'Documentos/Vazia/',
    ])
    expect(text('Documentos/Projetos/Antigos/Velho.md')).toBe('v')
  })

  it('3. names and text as they are (accents, line breaks, other kinds of file), and nothing of DrivePad itself', async () => {
    const docs = await device.folder('Ação & Café ☕')
    const content = 'Olá, mundo! ção ü 日本語 😀\r\n\r\n```js\nconst a = 1\n```\n\ttab e espaço final   \n'
    const a = await note('Diário — março', content, docs)
    const b = await note('lista', 'pão\nleite', docs, { format: 'text' })
    const c = await note('config.json', '{ "a": 1 }\n', docs, { format: 'text', newFileExtension: '' })

    const { names, text, bytes } = await zipOf(docs)
    expect(names).toEqual(['Ação & Café ☕/', 'Ação & Café ☕/Diário — março.md', 'Ação & Café ☕/config.json', 'Ação & Café ☕/lista.txt'])
    expect(text('Ação & Café ☕/Diário — março.md')).toBe(content)
    expect(text('Ação & Café ☕/lista.txt')).toBe('pão\nleite')
    expect(text('Ação & Café ☕/config.json')).toBe('{ "a": 1 }\n')
    // Names are marked as UTF-8 (general purpose flag, bit 11), so every unzip tool reads the accents right.
    const firstHeaderFlags = bytes[6] | (bytes[7] << 8)
    expect(firstHeaderFlags & 0x800).toBe(0x800)
    // No IDs, account, dates of sync or anything else stored about the notes.
    const raw = new TextDecoder('latin1').decode(bytes)
    for (const id of [a.id, b.id, c.id, docs, 'alice', 'drivepad-asset:', 'localVersion']) expect(raw).not.toContain(id)
  })

  it('3. only what a system refuses in a name is changed', async () => {
    expect(safeName('a/b\\c:d*e?f"g<h>i|j', 'x')).toBe('a_b_c_d_e_f_g_h_i_j')
    expect(safeName('fim. . ', 'x')).toBe('fim')
    expect(safeName('CON', 'x')).toBe('CON_')
    expect(safeName('nul.txt', 'x')).toBe('nul_.txt')
    expect(safeName('  ', 'Sem título')).toBe('Sem título')
    expect(safeName('..', 'Pasta')).toBe('Pasta')
    expect(safeName('Café ☕ (2024)', 'x')).toBe('Café ☕ (2024)')
    expect(safeName('a'.repeat(300), 'x')).toHaveLength(120)

    // DrivePad keeps such characters out of names it is given; written here as a name from elsewhere could be.
    const docs = await device.folder('Pasta')
    await device.db.folders.update(docs, { name: 'Pasta: 1/2' })
    const { id } = await note('Relatório', 'r', docs)
    await device.db.notes.update(id, { title: 'Relatório: 2024/25?' })
    expect((await zipOf(docs)).names).toEqual(['Pasta_ 1_2/', 'Pasta_ 1_2/Relatório_ 2024_25_.md'])
  })
})

describe('images', () => {
  it('4. go in Assets at the root of the folder, byte for byte, and the notes point to them by relative paths', async () => {
    const docs = await device.folder('Documentos')
    const projects = await device.folder('Projetos', docs)
    const photo = await image(png(), 'foto da praia.png')
    const jpeg = await image(JPEG, 'retrato.jpg')
    const webp = await image(WEBP.lossy, 'mapa.webp')
    await note('Início', `Antes ${ref(photo, 'praia', '#w=400')} depois\n\n${ref(webp, 'mapa', ' "Título"')}`, docs)
    await note('Projeto A', `# A\n\n${ref(jpeg, 'eu')}\n\n\`${ref(photo)}\` em código fica como está`, projects)

    const { names, files, text } = await zipOf(docs)
    expect(names).toEqual([
      'Documentos/',
      'Documentos/Assets/',
      'Documentos/Assets/foto da praia.png',
      'Documentos/Assets/mapa.webp',
      'Documentos/Assets/retrato.jpg',
      'Documentos/Início.md',
      'Documentos/Projetos/',
      'Documentos/Projetos/Projeto A.md',
    ])
    expect(text('Documentos/Início.md')).toBe('Antes ![praia](Assets/foto%20da%20praia.png) depois\n\n![mapa](Assets/mapa.webp "Título")')
    expect(text('Documentos/Projetos/Projeto A.md')).toBe(`# A\n\n![eu](../Assets/retrato.jpg)\n\n\`${ref(photo)}\` em código fica como está`)
    expect(files['Documentos/Assets/foto da praia.png']).toEqual(png())
    expect(files['Documentos/Assets/retrato.jpg']).toEqual(JPEG)
    expect(files['Documentos/Assets/mapa.webp']).toEqual(WEBP.lossy)
  })

  it('5. one shared by several notes goes once; images no included note shows do not go', async () => {
    const docs = await device.folder('Documentos')
    const sub = await device.folder('Sub', docs)
    const shared = await image(png(), 'logo.png')
    const unused = await image(png(4, 4), 'sobra.png')
    const elsewhere = await image(JPEG, 'outra.jpg')
    const sameName = await image(png(5, 5), 'logo.png') // another image with the same name
    await note('A', `${ref(shared)} ${ref(shared, 'de novo')}`, docs)
    await note('B', ref(shared), sub)
    await note('C', `${ref(sameName)}`, sub)
    await note('Fora', `${ref(elsewhere)} ${ref(unused)}`, null)

    const { plan, names, text, files } = await zipOf(docs)
    expect(names.filter((n) => n.includes('Assets/') && !n.endsWith('/'))).toEqual(['Documentos/Assets/logo 2.png', 'Documentos/Assets/logo.png'])
    expect(plan.images).toBe(2)
    expect(text('Documentos/A.md')).toBe('![foto](Assets/logo.png) ![de novo](Assets/logo.png)')
    expect(text('Documentos/Sub/B.md')).toBe('![foto](../Assets/logo.png)')
    expect(text('Documentos/Sub/C.md')).toBe('![foto](../Assets/logo%202.png)')
    expect(files['Documentos/Assets/logo 2.png']).toEqual(png(5, 5))
  })

  it('6. needs nothing but this device: no Drive, no network', async () => {
    const docs = await device.folder('Documentos')
    const photo = await image(png(), 'foto.png')
    await device.notes.create({ title: 'Sincronizada', content: ref(photo), folderId: docs, accountId: 'alice' })
    await device.sync() // in Drive too, as most notes are
    const calls = (drive as unknown as { calls: unknown[] }).calls.length
    const fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('navigator', { ...navigator, onLine: false })

    const { names, files } = await zipOf(docs)
    expect(names).toEqual(['Documentos/', 'Documentos/Assets/', 'Documentos/Assets/foto.png', 'Documentos/Sincronizada.md'])
    expect(files['Documentos/Assets/foto.png']).toEqual(png())
    expect(fetch).not.toHaveBeenCalled()
    expect((drive as unknown as { calls: unknown[] }).calls.length).toBe(calls)
  })

  it('7. missing or damaged ones are told before any ZIP is made; made without them only when asked, and then it says so', async () => {
    const docs = await device.folder('Documentos')
    const sub = await device.folder('Sub', docs)
    const fine = await image(png(), 'boa.png')
    const noBytes = await image(JPEG, 'sem bytes.jpg')
    const damaged = await image(WEBP.lossy, 'quebrada.webp')
    const unknown = '00000000-0000-4000-8000-000000000099'
    await device.db.assetBlobs.delete(noBytes)
    await device.db.assetBlobs.put({ id: damaged, blob: new Blob([new Uint8Array(3)], { type: 'image/webp' }) })
    await note('A', `${ref(fine, 'boa')}\n${ref(noBytes, 'sem bytes')}`, docs)
    await note('B', `${ref(unknown, 'nunca vista')}\n${ref(damaged, 'quebrada')}`, sub)

    const plan = (await planFolderZip(docs, sources))!
    expect(plan.missing).toEqual([
      { note: 'A.md', alt: 'sem bytes', reason: 'not-here' },
      { note: 'Sub/B.md', alt: 'nunca vista', reason: 'not-here' },
      { note: 'Sub/B.md', alt: 'quebrada', reason: 'damaged' },
    ])
    await expect(packFolderZip(plan)).rejects.toThrow('imagens ausentes') // never silently incomplete

    const { names, text, files } = await zipOf(docs, { withMissingReport: true })
    expect(names).toEqual(['Documentos/', 'Documentos/A.md', 'Documentos/Assets/', 'Documentos/Assets/boa.png', `Documentos/${MISSING_REPORT}`, 'Documentos/Sub/', 'Documentos/Sub/B.md'])
    expect(files['Documentos/Assets/boa.png']).toEqual(png())
    // Where they would be: the note says which image it was, and nothing points to DrivePad's own addresses.
    expect(text('Documentos/A.md')).toBe('![boa](Assets/boa.png)\n![sem bytes](Assets/sem%20bytes.jpg)')
    expect(text('Documentos/Sub/B.md')).toBe('![nunca vista](../Assets/imagem)\n![quebrada](../Assets/quebrada.webp)')
    const report = text(`Documentos/${MISSING_REPORT}`)
    expect(report).toContain('- A.md: “sem bytes”')
    expect(report).toContain('- Sub/B.md: “nunca vista”')
    expect(report).toContain('- Sub/B.md: “quebrada” (danificada neste dispositivo)')
  })
})

describe('names that clash', () => {
  it('8. get " 2", " 3"… in the same folder; nothing is overwritten and every text is kept', async () => {
    const docs = await device.folder('Documentos')
    const a = await note('Nota 1', 'primeira', docs)
    const b = await note('Nota 2', 'segunda', docs)
    // Different names that become the same one once made valid (as names from elsewhere can be).
    await device.db.notes.update(a.id, { title: 'Nota: 1' })
    await device.db.notes.update(b.id, { title: 'Nota? 1' })
    const c = await note('Outra', 'terceira', docs)
    const d = await note('Mais uma', 'quarta', docs)
    // As two devices can leave it (each made "Ideias" offline): same title, and only a capital apart.
    await device.db.notes.update(c.id, { title: 'Ideias' })
    await device.db.notes.update(d.id, { title: 'ideias' })
    await device.folder('Assets', docs) // a folder of the user's own with that name
    const photo = await image(png(), 'foto.png')
    await note('Com imagem', ref(photo), docs)
    await note('Projetos', 'um arquivo sem extensão', docs, { format: 'text', newFileExtension: '' })
    await device.folder('Projetos', docs)

    const { names, text } = await zipOf(docs)
    expect(names).toEqual([
      'Documentos/',
      'Documentos/Assets 2/',
      'Documentos/Assets 2/foto.png',
      'Documentos/Assets/',
      'Documentos/Com imagem.md',
      'Documentos/Ideias.md',
      'Documentos/Nota_ 1 2.md',
      'Documentos/Nota_ 1.md',
      'Documentos/Projetos 2',
      'Documentos/Projetos/',
      'Documentos/ideias 2.md',
    ])
    expect([text('Documentos/Nota_ 1.md'), text('Documentos/Nota_ 1 2.md')].sort()).toEqual(['primeira', 'segunda'])
    expect([text('Documentos/Ideias.md'), text('Documentos/ideias 2.md')].sort()).toEqual(['quarta', 'terceira'])
    expect(text('Documentos/Projetos 2')).toBe('um arquivo sem extensão')
    expect(text('Documentos/Com imagem.md')).toBe('![foto](Assets%202/foto.png)')
  })
})

describe('safety', () => {
  it('9. changes nothing stored: notes, folders, versions, images, the sync queue', async () => {
    const docs = await device.folder('Documentos')
    const photo = await image(png(), 'foto.png')
    const gone = await image(JPEG, 'gone.jpg')
    await device.db.assetBlobs.delete(gone)
    const n = await device.notes.create({ title: 'A', content: `${ref(photo)} ${ref(gone)}`, folderId: docs, accountId: 'alice' })
    await device.sync()
    await device.notes.updateContent(n.id, `${ref(photo)} ${ref(gone)} editado`) // something waiting to be sent
    await device.db.noteRevisions.add({ noteId: n.id, content: 'antes', reason: 'overwritten', createdAt: 1 } as never)
    const before = await everything()
    expect(before.syncQueue).toHaveLength(1)

    await zipOf(docs, { withMissingReport: true })
    await planFolderZip(docs, sources)
    expect(await everything()).toEqual(before)
  })

  it('10. cancelled while packing: stops, gives no ZIP, and can be done again', async () => {
    const docs = await device.folder('Documentos')
    for (let i = 0; i < 5; i++) await note(`Nota ${i}`, `texto ${i}`, docs)
    await note('Imagem', ref(await image(png(), 'foto.png')), docs)
    const plan = (await planFolderZip(docs, sources)) as ZipPlan

    const controller = new AbortController()
    const seen: number[] = []
    const packing = packFolderZip(plan, {
      signal: controller.signal,
      onProgress: ({ done }) => {
        seen.push(done)
        if (done === 2) controller.abort()
      },
    })
    await expect(packing).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toEqual([0, 1, 2])

    const before = new AbortController()
    before.abort()
    await expect(packFolderZip(plan, { signal: before.signal })).rejects.toMatchObject({ name: 'AbortError' })

    // While an image is being read.
    const slow = new AbortController()
    const image2 = plan.entries.find((e) => e.type === 'image') as { blob: Blob }
    const read = vi.spyOn(image2.blob, 'stream').mockImplementation(() => {
      slow.abort()
      return new Blob([png()]).stream()
    })
    await expect(packFolderZip(plan, { signal: slow.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalled()
    read.mockRestore()

    const again = await packFolderZip(plan)
    expect(Object.keys(unzipSync(new Uint8Array(await again.arrayBuffer())))).toHaveLength(9)
  })

  it('a folder that is gone gives no plan', async () => {
    const docs = await device.folder('Documentos')
    await device.folders.remove(docs)
    expect(await planFolderZip(docs, sources)).toBeNull()
  })
})
