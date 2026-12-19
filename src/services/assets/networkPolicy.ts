/** What the browser tells about the connection (Network Information API: only Chromium-based browsers have it). */
export interface ConnectionInfo {
  type?: string
  saveData?: boolean
}

/**
 * Downloads of images that are not on screen (docs/ARCHITECTURE.md §11.8). By default only on Wi-Fi (or a cable).
 * Most browsers do not say which network is in use: then a phone or tablet is taken as possibly on mobile data,
 * and a computer is not. The user may allow mobile data in Settings. Images on screen are always downloaded.
 */
export function backgroundDownloadsAllowed({
  allowedOnMobileData,
  connection,
  touchFirst,
}: {
  allowedOnMobileData: boolean
  connection: ConnectionInfo | undefined
  /** The main pointer is a finger (phones and tablets). */
  touchFirst: boolean
}): boolean {
  if (allowedOnMobileData) return true
  if (connection?.saveData) return false
  if (connection?.type === 'wifi' || connection?.type === 'ethernet') return true
  if (connection?.type === 'cellular') return false
  return !touchFirst
}
