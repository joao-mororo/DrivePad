import { useEffect } from 'react'
import { AppProviders } from '@/app/providers/AppProviders'
import { AppLayout } from '@/components/layout/AppLayout'
import { accountService, startSessionMonitor } from '@/services/google'
import { requestPersistentStorage } from '@/services/storage/persistence'
import { startSync } from '@/services/sync'

export default function App() {
  useEffect(() => {
    void requestPersistentStorage()
    // Restores the remembered Google account without any popup or network call.
    void accountService.init()
    // Background sync: runs only while an account is connected; never blocks editing.
    const stopSync = startSync()
    const stopSessionMonitor = startSessionMonitor()
    return () => {
      stopSessionMonitor()
      stopSync()
    }
  }, [])

  return (
    <AppProviders>
      <AppLayout />
    </AppProviders>
  )
}
