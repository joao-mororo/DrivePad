/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  /** OAuth 2.0 Web client ID from Google Cloud. Not a secret, but kept out of the repository (.env.local). */
  readonly VITE_GOOGLE_CLIENT_ID?: string
  /** `server`: sign-in through /api/auth with automatic renewal (validation builds). Anything else: GIS. */
  readonly VITE_DRIVEPAD_AUTH_MODE?: string
  /** `true` lifts the "never create a DrivePad folder" guard of the server sign-in validation. */
  readonly VITE_DRIVEPAD_ALLOW_FOLDER_CREATE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
