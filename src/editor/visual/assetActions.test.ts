// @vitest-environment jsdom
import { undo } from '@codemirror/commands'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RELEASE_DELAY_MS } from '@/features/assets/assetImages'
import { assetId, assetRef, fakeAssets } from '@/test/assets'
import { mountVisual } from '@/test/visualEditor'
import { describeImage, removeImage, selectedImage } from './assetActions'
import { createVisualSurface } from './visualSurface'

let assets: ReturnType<typeof fakeAssets>
let editors: ReturnType<typeof mountVisual>[]
const mount = (text: string, callbacks: Parameters<typeof mountVisual>[1] = {}) => {
  const editor = mountVisual(text, callbacks)
  editors.push(editor)
  return editor
}
const settle = () => vi.advanceTimersByTimeAsync(20)
const click = (el: Element) => el.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
const tooltip = () => document.querySelector('.md-image-actions')
const button = (label: string) => [...(tooltip()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label)!

beforeEach(() => {
  vi.useFakeTimers()
  assets = fakeAssets()
  editors = []
  for (const n of [1, 2]) assets.add(n)
})
afterEach(async () => {
  for (const editor of editors) editor.destroy()
  await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
  expect(assets.live.size).toBe(0)
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('selecting an image', () => {
  it('a click selects the whole image, marked, with its actions', async () => {
    const e = mount(`Antes|\n${assetRef(1, 'Praia')}\ndepois`)
    await settle()
    expect(tooltip()).toBeNull()
    click(e.$('.md-asset')[0])
    await settle()
    expect(e.marked).toBe(`Antes\n|${assetRef(1, 'Praia')}|\ndepois`)
    expect(selectedImage(e.view.state)).toMatchObject({ assetId: assetId(1), alt: 'Praia' })
    expect(e.$('.md-asset.md-asset-selected').length).toBe(1)
    expect([...tooltip()!.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Descrição', 'Abrir', 'Remover'])
    // Elsewhere: no longer selected.
    e.view.dispatch({ selection: { anchor: 0 } })
    await settle()
    expect(tooltip()).toBeNull()
    expect(e.$('.md-asset-selected').length).toBe(0)
  })

  it('a click on text is a click on text; links and other images are not touched', async () => {
    const e = mount(`|Texto ${assetRef(1)} e ![web](https://example.com/a.png)`)
    await settle()
    click(e.lines()[0])
    expect(selectedImage(e.view.state)).toBeNull()
    e.view.dispatch({ selection: { anchor: 6, head: 6 + assetRef(1).length - 1 } })
    expect(selectedImage(e.view.state)).toBeNull() // not exactly the image
  })

  it('read-only (while the app starts): only "Abrir", and nothing changes', async () => {
    const surface = createVisualSurface(document.body.appendChild(document.createElement('div')), { label: 'Nota', placeholder: '', readOnly: true, wordWrap: true })
    surface.load(assetRef(1))
    surface.view.dispatch({ selection: { anchor: 0, head: assetRef(1).length } })
    await settle()
    expect([...tooltip()!.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Abrir'])
    removeImage(surface.view, selectedImage(surface.view.state)!)
    describeImage(surface.view, selectedImage(surface.view.state)!, 'x')
    expect(surface.getText()).toBe(assetRef(1))
    surface.destroy()
  })

  it('selected, Backspace removes it like any selected text', async () => {
    const e = mount(`a|\n${assetRef(1)}\nb`)
    await settle()
    click(e.$('.md-asset')[0])
    e.key('Backspace')
    expect(e.text).toBe('a\n\nb')
  })
})

describe('the actions', () => {
  it('"Descrição" and "Abrir" go to whoever shows the editor, with the image', async () => {
    const onDescribeImage = vi.fn()
    const onOpenImage = vi.fn()
    const e = mount(`|${assetRef(2, 'Mapa')}`, { onDescribeImage, onOpenImage })
    await settle()
    click(e.$('.md-asset')[0])
    await settle()
    button('Descrição').click()
    button('Abrir').click()
    expect(onDescribeImage).toHaveBeenCalledWith(expect.objectContaining({ assetId: assetId(2), alt: 'Mapa' }))
    expect(onOpenImage).toHaveBeenCalledWith(expect.objectContaining({ assetId: assetId(2) }))
  })

  it('the description changes only between the brackets, kept selected, and can be undone', async () => {
    const e = mount(`Antes ${assetRef(1, 'velha')} depois|`)
    await settle()
    click(e.$('.md-asset')[0])
    const image = selectedImage(e.view.state)!
    describeImage(e.view, image, 'Praia [2024]\nao pôr do sol')
    expect(e.text).toBe(`Antes ![Praia \\[2024\\] ao pôr do sol](drivepad-asset:${assetId(1)}) depois`)
    expect(selectedImage(e.view.state)).toMatchObject({ alt: 'Praia [2024] ao pôr do sol' })
    describeImage(e.view, selectedImage(e.view.state)!, '')
    expect(e.text).toBe(`Antes ![](drivepad-asset:${assetId(1)}) depois`)
    undo(e.view)
    undo(e.view)
    expect(e.text).toBe(`Antes ${assetRef(1, 'velha')} depois`)
  })

  it('the text changed while the dialog was open: the image is found where it is, or left alone', async () => {
    const e = mount(`|${assetRef(1, 'a')}`)
    await settle()
    click(e.$('.md-asset')[0])
    const image = selectedImage(e.view.state)!
    e.view.dispatch({ changes: { from: 0, insert: 'novo ' } })
    describeImage(e.view, image, 'b') // its old place no longer starts an image
    expect(e.text).toBe(`novo ${assetRef(1, 'a')}`)
  })

  it('removing takes out the reference (and its line, when alone), keeps the image, and can be undone', async () => {
    const text = `Antes\n${assetRef(1)}\ndepois ${assetRef(2)} fim`
    const e = mount(`|${text}`)
    await settle()
    click(e.$('.md-asset')[0])
    await settle()
    button('Remover').click()
    expect(e.text).toBe(`Antes\ndepois ${assetRef(2)} fim`)
    click(e.$('.md-asset')[0])
    removeImage(e.view, selectedImage(e.view.state)!)
    expect(e.text).toBe('Antes\ndepois  fim')
    // Nothing deleted: the images are still there to come back.
    expect(await assets.getBlob.getMockImplementation()!(assetId(1))).toBeDefined()
    undo(e.view)
    undo(e.view)
    expect(e.text).toBe(text)
  })

  it('each action is its own undo step, however soon after the last change (found in Chrome)', async () => {
    // Removing right after describing (or typing next to it): one Ctrl+Z brought the image back without what had
    // just been done, because the editor joined the removal to the change before it.
    const e = mount(`Antes\n${assetRef(1)}|\ndepois`)
    await settle()
    e.view.dispatch(e.view.state.replaceSelection(' x'))
    click(e.$('.md-asset')[0])
    describeImage(e.view, selectedImage(e.view.state)!, 'Praia')
    removeImage(e.view, selectedImage(e.view.state)!)
    expect(e.text).toBe('Antes\n x\ndepois')
    undo(e.view)
    expect(e.text).toBe(`Antes\n${assetRef(1, 'Praia')} x\ndepois`)
    undo(e.view)
    expect(e.text).toBe(`Antes\n${assetRef(1)} x\ndepois`)
  })

  it('an image alone at the end, or alone in the note', async () => {
    const e = mount(`Antes\n${assetRef(1)}|`)
    await settle()
    click(e.$('.md-asset')[0])
    removeImage(e.view, selectedImage(e.view.state)!)
    expect(e.text).toBe('Antes')
    const only = mount(`|${assetRef(1)}`)
    await settle()
    click(only.$('.md-asset')[0])
    removeImage(only.view, selectedImage(only.view.state)!)
    expect(only.text).toBe('')
  })
})

describe('inserting through the surface', () => {
  it('at the caret, as one undoable change, the caret after it', async () => {
    const e = mount('um |dois')
    e.surface.insertText(`\n${assetRef(1)}\n`)
    expect(e.marked).toBe(`um \n${assetRef(1)}\n|dois`)
    undo(e.view)
    expect(e.text).toBe('um dois')
  })

  it('at a given place (a drop), wherever the caret is', async () => {
    const e = mount('|um dois')
    e.surface.insertText(assetRef(1), 3)
    expect(e.marked).toBe(`um ${assetRef(1)}|dois`)
    e.surface.insertText('x', 999)
    expect(e.text.endsWith('x')).toBe(true)
  })
})
