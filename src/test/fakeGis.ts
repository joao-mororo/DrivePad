import { DRIVE_SCOPE } from '@/services/google/googleAuth'

type Config = Parameters<NonNullable<Window['google']>['accounts']['oauth2']['initTokenClient']>[0]
type TokenResponse = Parameters<Config['callback']>[0]

/** Fake Google Identity Services token client. */
export function fakeGis() {
  const popups: { config: Config; overrides: { prompt?: string; login_hint?: string } | undefined }[] = []
  const oauth2 = {
    initTokenClient(config: Config) {
      return {
        requestAccessToken(overrides?: { prompt?: string; login_hint?: string }) {
          popups.push({ config, overrides })
        },
      }
    },
    hasGrantedAllScopes: (response: TokenResponse, ...scopes: string[]) =>
      scopes.every((s) => (response.scope ?? '').split(' ').includes(s)),
    revoke: (_token: string, done?: () => void) => done?.(),
  }
  return {
    oauth2,
    popups,
    /** Google answers the latest popup. */
    grant(accessToken: string, expiresIn: number | string | undefined = 3599, scope = DRIVE_SCOPE) {
      popups.at(-1)!.config.callback({ access_token: accessToken, expires_in: expiresIn, scope })
    },
    close(type: 'popup_closed' | 'popup_failed_to_open' = 'popup_closed') {
      popups.at(-1)!.config.error_callback?.({ type })
    },
  }
}
