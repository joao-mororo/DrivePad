import { expect, it } from 'vitest'
import { md5 } from './md5'

// Reference values from Node's crypto.createHash('md5') on the UTF-8 bytes.
it.each([
  ['', 'd41d8cd98f00b204e9800998ecf8427e'],
  ['abc', '900150983cd24fb0d6963f7d28e17f72'],
  ['The quick brown fox jumps over the lazy dog', '9e107d9d372bb6826bd81d3542a419d6'],
  ['ação — ✓ 😀\r\nlinha', '24004c1544f49938a588d645ed337c83'],
  ['x'.repeat(1000), '398533d48111e9f664b1f64cb10c4b63'],
])('md5(%j)', (input, expected) => {
  expect(md5(input)).toBe(expected)
})
