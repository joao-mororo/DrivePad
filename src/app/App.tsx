import { useEffect } from 'react'
import { AppProviders } from '@/app/providers/AppProviders'
import { AppLayout } from '@/components/layout/AppLayout'
import { completeAuthRedirect, takeAuthRedirect } from '@/features/authentication/authRedirect'
import { startAssetSync } from '@/services/assets'
import { accountService, startSessionMonitor } from '@/services/google'
import { requestPersistentStorage } from '@/services/storage/persistence'
import { startSync } from '@/services/sync'

export default function App() {
  useEffect(() => {
    void requestPersistentStorage()
    // Back from Google (server sign-in only): the result is in the address, read once.
    const redirect = takeAuthRedirect()
    // Restores the remembered Google account without any popup (GIS: no network call either).
    const ready = accountService.init().then(() => (redirect ? completeAuthRedirect(redirect) : undefined))
    // Background sync: runs only while an account is connected; never blocks editing.
    const stopSync = startSync()
    // Images: after the notes, apart from them (their own lock and records); a failure never holds up a note.
    const stopAssetSync = startAssetSync()
    // Server sign-in: automatic attempts start once startup (and the return from Google) is done.
    const stopSessionMonitor = startSessionMonitor({ after: ready })
    return () => {
      stopSessionMonitor()
      stopAssetSync()
      stopSync()
    }
  }, [])

  return (
    <AppProviders>
      <AppLayout />
    </AppProviders>
  )
}
