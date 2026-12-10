// Minimal typings for the parts of Google Identity Services (token model) we use.
// https://developers.google.com/identity/oauth2/web/reference/js-reference

interface GisTokenResponse {
  access_token?: string
  expires_in?: number | string
  scope?: string
  error?: string
  error_description?: string
}

interface GisTokenClientConfig {
  client_id: string
  scope: string
  callback: (response: GisTokenResponse) => void
  error_callback?: (error: { type: 'popup_failed_to_open' | 'popup_closed' | 'unknown'; message?: string }) => void
  prompt?: '' | 'none' | 'consent' | 'select_account'
  include_granted_scopes?: boolean
}

interface GisTokenClient {
  requestAccessToken(overrides?: { prompt?: '' | 'none' | 'consent' | 'select_account'; login_hint?: string }): void
}

interface Window {
  google?: {
    accounts: {
      oauth2: {
        initTokenClient(config: GisTokenClientConfig): GisTokenClient
        hasGrantedAllScopes(response: GisTokenResponse, ...scopes: string[]): boolean
        revoke(token: string, done?: () => void): void
      }
    }
  }
}
