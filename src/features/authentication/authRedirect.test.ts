import { describe, expect, it, vi } from 'vitest'

vi.mock('@/services/google', () => ({ accountService: {} }))
const { takeAuthRedirect } = await import('./authRedirect')

function at(url: string) {
  const replaced: string[] = []
  const location = { href: `https://drivepad.example${url}` } as Location
  const history = { state: null, replaceState: (_: unknown, __: string, next: string) => replaced.push(next) } as unknown as History
  return { result: takeAuthRedirect(location, history), replaced }
}

describe('return from the server sign-in', () => {
  it('nothing to do on a normal start; the address is left alone', () => {
    expect(at('/?x=1')).toEqual({ result: null, replaced: [] })
  })

  it('connected: gives the session id and removes it from the address (reload, history, sharing)', () => {
    expect(at('/?drivepad_auth=connected&sid=AbC_12-x&keep=1#top')).toEqual({
      result: { result: 'connected', sid: 'AbC_12-x' },
      replaced: ['/?keep=1#top'],
    })
  })

  it('a known error code is kept; anything else becomes a generic failure', () => {
    expect(at('/?drivepad_auth=error&code=session_limit').result).toEqual({ result: 'error', code: 'session_limit' })
    expect(at('/?drivepad_auth=error&code=<script>').result).toEqual({ result: 'error', code: 'denied' })
    expect(at('/?drivepad_auth=connected&sid=../../x').result).toEqual({ result: 'error', code: 'denied' })
    expect(at('/?drivepad_auth=cancelled').result).toEqual({ result: 'cancelled' })
  })
})
