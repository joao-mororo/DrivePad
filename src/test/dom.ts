/** Layout APIs CodeMirror calls that jsdom does not have. Import it in tests that mount an editor. */
const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList
Range.prototype.getClientRects ??= rects
Range.prototype.getBoundingClientRect ??= () => new DOMRect()
if (!('DOMRect' in globalThis)) {
  Object.assign(globalThis, {
    DOMRect: class {
      x = 0
      y = 0
      width = 0
      height = 0
      top = 0
      left = 0
      right = 0
      bottom = 0
    },
  })
}
window.matchMedia ??= (query: string) =>
  ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Element.prototype.scrollIntoView ??= () => {}
