import { AuthRequiredError } from './driveErrors'

/** Only access to files created by DrivePad itself (docs/ARCHITECTURE.md, R1). */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const GIS_SRC = 'https://accounts.google.com/gsi/client'
/** Renew a little before Google's expiry so requests never race it. */
const EXPIRY_MARGIN_MS = 60_000

export function getGoogleClientId(): string | null {
  const id = import.meta.env.VITE_GOOGLE_CLIENT_ID
  return id && id.trim() ? id.trim() : null
}

export class AuthCancelledError extends Error {
  constructor(message = 'A autorização foi cancelada.') {
    super(message)
    this.name = 'AuthCancelledError'
  }
}

let gisLoading: Promise<void> | null = null

/** Loads the GIS script on demand (never at startup: the app must work offline). */
function loadGis(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  gisLoading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = GIS_SRC
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => {
      gisLoading = null
      script.remove()
      reject(new Error('Não foi possível carregar o login do Google. Verifique a conexão.'))
    }
    document.head.appendChild(script)
  })
  return gisLoading
}

export interface GoogleAuth {
  /** Opens Google's authorization popup. Must be called from a user gesture. */
  authorize(options?: { loginHint?: string; selectAccount?: boolean }): Promise<void>
  /** A valid access token, or AuthRequiredError: tokens are never renewed without the user. */
  getAccessToken(): Promise<string>
  hasValidToken(): boolean
  /** Forgets the token and revokes the grant at Google. Files in Drive are untouched. */
  signOut(): Promise<void>
}

/**
 * GIS token model: short-lived access token kept in memory only. There is no
 * refresh token in a browser-only app; when it expires the user re-authorizes
 * (usually a single click, no consent screen).
 */
export function createGoogleAuth(clientId: string, now: () => number = Date.now): GoogleAuth {
  let token: { value: string; expiresAt: number } | null = null

  return {
    async authorize({ loginHint, selectAccount } = {}) {
      await loadGis()
      const oauth2 = window.google!.accounts.oauth2
      token = await new Promise((resolve, reject) => {
        const client = oauth2.initTokenClient({
          client_id: clientId,
          scope: DRIVE_SCOPE,
          callback: (response) => {
            if (response.error || !response.access_token) {
              reject(new AuthCancelledError(response.error_description ?? response.error ?? undefined))
              return
            }
            if (!oauth2.hasGrantedAllScopes(response, DRIVE_SCOPE)) {
              reject(new AuthCancelledError('O acesso ao Google Drive não foi autorizado.'))
              return
            }
            resolve({ value: response.access_token, expiresAt: now() + Number(response.expires_in ?? 3600) * 1000 })
          },
          error_callback: (error) =>
            reject(
              new AuthCancelledError(
                error.type === 'popup_failed_to_open'
                  ? 'O navegador bloqueou a janela de login do Google.'
                  : 'A janela de login foi fechada antes de concluir.',
              ),
            ),
        })
        client.requestAccessToken({ prompt: selectAccount ? 'select_account' : '', login_hint: loginHint })
      })
    },

    async getAccessToken() {
      if (!token || token.expiresAt - EXPIRY_MARGIN_MS <= now()) {
        token = null
        throw new AuthRequiredError()
      }
      return token.value
    },

    hasValidToken: () => token !== null && token.expiresAt - EXPIRY_MARGIN_MS > now(),

    async signOut() {
      const current = token
      token = null
      if (current && window.google?.accounts?.oauth2) {
        await new Promise<void>((resolve) => window.google!.accounts.oauth2.revoke(current.value, resolve))
      }
    },
  }
}
