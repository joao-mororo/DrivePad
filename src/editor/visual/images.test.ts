// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RELEASE_DELAY_MS } from '@/features/assets/assetImages'
import { assetId, assetRef, fakeAssets, finishLoading } from '@/test/assets'
import { mountVisual } from '@/test/visualEditor'

let assets: ReturnType<typeof fakeAssets>
let editors: ReturnType<typeof mountVisual>[]
const mount = (text: string) => {
  const editor = mountVisual(text)
  editors.push(editor)
  return editor
}
const settle = () => vi.advanceTimersByTimeAsync(20)
const imgs = (e: ReturnType<typeof mountVisual>) => e.$('.md-asset img') as HTMLImageElement[]
const states = (e: ReturnType<typeof mountVisual>) => e.$('.md-asset').map((el) => /md-asset-(\w+)/.exec(el.className)![1])

beforeEach(() => {
  vi.useFakeTimers()
  assets = fakeAssets()
  editors = []
})
afterEach(async () => {
  for (const editor of editors) editor.destroy()
  await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
  // Whatever the test did, nothing stays in memory.
  expect(assets.live.size).toBe(0)
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('showing', () => {
  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])('%s: in its place in the text, without the syntax, with the original file', async (mime) => {
    assets.add(1, {}, mime)
    const text = `Antes ${assetRef(1, 'Praia')} depois`
    const e = mount(text)
    expect(states(e)).toEqual(['loading'])
    await settle()
    expect(states(e)).toEqual(['ready'])
    const [img] = imgs(e)
    expect(img.alt).toBe('Praia')
    expect(assets.live.get(img.src)!.type).toBe(mime)
    expect(e.shown).toEqual(['Antes  depois'])
    expect(img.closest('.cm-line')!.textContent).toBe('Antes  depois')
    expect(e.text).toBe(text)
  })

  it('its place is kept before it loads, with the right proportions', async () => {
    assets.add(1, { width: 1200, height: 800 })
    assets.getBlob.mockReturnValue(new Promise(() => {}) as never)
    const e = mount(assetRef(1))
    await settle()
    expect(states(e)).toEqual(['loading'])
    expect(e.$('.md-asset-place')[0].style.aspectRatio).toBe('1200 / 800')
    expect(e.$('.md-asset-place')[0].style.width).toContain('1200px')
  })

  it('the width in the reference is only how it is shown', async () => {
    assets.add(1, { width: 4000, height: 3000 })
    const e = mount(assetRef(1, 'x', '#w=250'))
    await settle()
    expect(imgs(e)[0].style.width).toContain('250px')
    expect(imgs(e)[0].style.aspectRatio).toBe('4000 / 3000')
  })

  it('a size that is missing or wrong: the image has the last word', async () => {
    assets.add(1, { width: 0, height: NaN })
    assets.add(2, { width: 10, height: 10 })
    const e = mount(`${assetRef(1)} ${assetRef(2)}`)
    await settle()
    expect(imgs(e)[0].style.aspectRatio).toBe('')
    for (const img of imgs(e)) finishLoading(img, 640, 480)
    expect(imgs(e).map((img) => img.style.aspectRatio)).toEqual(['640 / 480', '640 / 480'])
  })

  it('several, the same one repeated: each is read once', async () => {
    assets.add(1)
    assets.add(2)
    const e = mount(`${assetRef(1)} ${assetRef(2)}\n\n- ${assetRef(1)}\n\n> ${assetRef(1)}\n\n| a |\n|---|\n| ${assetRef(2)} |`.replace(/\|/g, '¦'))
    await settle()
    expect(states(e)).toEqual(Array(5).fill('ready'))
    expect(assets.getMany).toHaveBeenCalledTimes(1)
    expect(assets.getBlob).toHaveBeenCalledTimes(2)
    expect(assets.live.size).toBe(2)
  })

  it('in code, fenced or indented, the reference is text', async () => {
    assets.add(1)
    const e = mount(`\`${assetRef(1)}\`\n\n\`\`\`\n${assetRef(1)}\n\`\`\`\n\ntexto\n\n    ${assetRef(1)}\n    ${assetRef(1)}\n\nfim`)
    await settle()
    expect(e.$('.md-asset')).toHaveLength(0)
    expect(assets.getBlob).not.toHaveBeenCalled()
  })

  it('external images are exactly as before, and never looked up here', async () => {
    const e = mount('![ok](https://ok.com/a.png) ![no](http://x/a.png) ![id](drivepad-asset:123)')
    await settle()
    expect((e.$('.md-image img') as HTMLImageElement[]).map((i) => [i.src, i.alt, i.style.cssText])).toEqual([['https://ok.com/a.png', 'ok', '']])
    expect(e.$('.md-asset')).toHaveLength(0)
    expect(e.$('.md-image-missing').map((i) => i.textContent)).toEqual(['🖼 no', '🖼 id'])
    expect(assets.getMany).not.toHaveBeenCalled()
    expect(assets.getBlob).not.toHaveBeenCalled()
  })
})

describe('when it cannot be shown', () => {
  it('not on this device', async () => {
    const e = mount(`a ${assetRef(9, 'Praia')} b`)
    await settle()
    expect(states(e)).toEqual(['unavailable'])
    expect(e.$('.md-asset')[0].textContent).toBe('🖼 Praia · indisponível neste dispositivo')
    expect(e.text).toBe(`a ${assetRef(9, 'Praia')} b`)
  })

  it.each([
    ['reports an error', (img: HTMLImageElement) => void img.dispatchEvent(new Event('error'))],
    ['"loads" something with no size', (img: HTMLImageElement) => finishLoading(img, 0, 0)],
  ])('the browser %s: marked as invalid everywhere, and the editor goes on', async (_, fail) => {
    assets.add(1)
    const e = mount(`${assetRef(1, 'Praia')} ${assetRef(1, 'Praia')} fim|`)
    await settle()
    fail(imgs(e)[0])
    expect(states(e)).toEqual(['invalid', 'invalid'])
    expect(e.$('.md-asset')[0].textContent).toBe('⚠ Praia · imagem inválida')
    expect(assets.live.size).toBe(0)
    e.type('!')
    expect(e.text).toBe(`${assetRef(1, 'Praia')} ${assetRef(1, 'Praia')} fim!`)
    expect(assets.getBlob).toHaveBeenCalledTimes(1)
  })

  it('reading fails: no promise is left unhandled', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    assets.getMany.mockRejectedValue(new Error('closed'))
    const e = mount(assetRef(1))
    await settle()
    expect(states(e)).toEqual(['unavailable'])
    expect(log).toHaveBeenCalledOnce()
  })

  it('a description with HTML in it is only text', async () => {
    const e = mount(assetRef(9, '<img src=x onerror=alert(1)>'))
    await settle()
    expect(e.$('.md-asset img')).toHaveLength(0)
    expect(e.$('.md-asset')[0].textContent).toContain('<img src=x')
  })
})

describe('with the caret next to it', () => {
  it('its address is not offered for editing; the one of an external image still is', () => {
    const onEditLink = vi.fn()
    const at = (text: string) => {
      const e = mountVisual(`|${text}`, { onEditLink })
      editors.push(e)
      return [e.view.dom.querySelector('.md-link-tooltip') !== null, e.key('k', { ctrl: true })]
    }
    expect(at(assetRef(1))).toEqual([false, false])
    expect(onEditLink).not.toHaveBeenCalled()
    expect(at('![a](https://x.com/a.png)')).toEqual([true, true])
    expect(onEditLink).toHaveBeenCalledOnce()
  })
})

describe('while the note changes', () => {
  it('typing around it keeps the same element and reads nothing', async () => {
    assets.add(1)
    const e = mount(`|texto ${assetRef(1)}`)
    await settle()
    const [img] = imgs(e)
    e.type('mais um pouco de ')
    e.key('Enter')
    await settle()
    expect(imgs(e)[0]).toBe(img)
    expect(assets.getMany).toHaveBeenCalledTimes(1)
    expect(assets.getBlob).toHaveBeenCalledTimes(1)
  })

  it('editing while it loads', async () => {
    assets.add(1)
    const e = mount(`|${assetRef(1)}`)
    e.type('abc ')
    await settle()
    expect(states(e)).toEqual(['ready'])
    expect(e.text).toBe(`abc ${assetRef(1)}`)
  })

  it('removed while it loads: nothing is left behind', async () => {
    assets.add(1)
    let answer!: (blob: Blob) => void
    assets.getBlob.mockReturnValue(new Promise((resolve) => (answer = resolve)) as never)
    const e = mount(`a ${assetRef(1)}`)
    e.view.dispatch({ changes: { from: 1, to: e.text.length } })
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    answer(new Blob(['x']))
    await settle()
    expect(e.$('.md-asset')).toHaveLength(0)
    expect(assets.live.size).toBe(0)
  })

  it('deleting the reference, and undoing', async () => {
    assets.add(1)
    const text = `a ${assetRef(1)} b`
    const e = mount(text)
    await settle()
    e.view.dispatch({ changes: { from: 2, to: text.length - 2 }, userEvent: 'delete' })
    expect(e.$('.md-asset')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    expect(assets.live.size).toBe(0)
    e.surface.undo()
    await settle()
    expect(states(e)).toEqual(['ready'])
    expect(e.text).toBe(text)
  })

  it('going quickly through notes: only the images of the last one stay', async () => {
    for (let n = 1; n <= 20; n++) assets.add(n)
    const e = mount('')
    for (let n = 1; n <= 20; n++) {
      e.surface.load(assetRef(n))
      if (n % 3 === 0) await settle()
    }
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS + 20)
    expect(states(e)).toEqual(['ready'])
    expect([...assets.live.keys()]).toEqual([imgs(e)[0].src])
    expect(assets.getBlob.mock.lastCall).toEqual([assetId(20)])
  })
})
