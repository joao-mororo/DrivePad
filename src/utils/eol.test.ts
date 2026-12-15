import { expect, it } from 'vitest'
import { detectEol, toEditorText, toStoredText } from './eol'

it.each(['a\nb', 'a\r\nb\r\n', '', 'a'])('%j survives the trip through the editor', (text) => {
  expect(toStoredText(toEditorText(text), detectEol(text))).toBe(text)
})
it('mixed line breaks are edited with \\n', () => {
  expect(detectEol('a\r\nb\nc')).toBe('\n')
  expect(detectEol('a\r\nb\rc')).toBe('\n')
  expect(toEditorText('a\r\nb\rc')).toBe('a\nb\nc')
})
