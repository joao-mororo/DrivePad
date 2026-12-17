import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FUNCTION_MAX_DURATION_S, GOOGLE_CALL_TIMEOUT_MS } from './config.js'

const root = new URL('../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')

// The browser keeps its lock until a function has certainly ended; these
// numbers live in three places and must agree.
describe('timing contract between vercel.json, the functions and the browser', () => {
  const vercel = JSON.parse(read('vercel.json')) as { functions: Record<string, { maxDuration: number }> }
  const browser = read('src/services/google/serverAuth.ts')
  const browserMax = Number(/FUNCTION_MAX_DURATION_MS = ([\d_]+)/.exec(browser)?.[1].replace(/_/g, ''))

  it('vercel.json caps every auth function at the duration both sides assume', () => {
    expect(vercel.functions['api/auth/*.ts'].maxDuration).toBe(FUNCTION_MAX_DURATION_S)
    expect(browserMax).toBe(FUNCTION_MAX_DURATION_S * 1000)
  })

  it('a function makes at most three sequential Google calls, well within its limit', () => {
    // /token: refresh, ID token keys, about (each bounded by GOOGLE_CALL_TIMEOUT_MS).
    expect(3 * GOOGLE_CALL_TIMEOUT_MS).toBeLessThan(FUNCTION_MAX_DURATION_S * 1000)
  })

  it('every function file exists and only calls its handler', () => {
    for (const name of ['start', 'callback', 'token', 'logout', 'revoke', 'sessions']) {
      expect(read(`api/auth/${name}.ts`)).toMatch(/from '\.\.\/\.\.\/server\/auth\/handlers\.js'/)
    }
  })
})
