import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from '@/app/App'
import { listenForLaunchedFiles } from '@/services/files/fileAccess'
import { captureInstallPrompt } from '@/services/pwa/install'
import { startServiceWorker } from '@/services/pwa/serviceWorker'
import '@/styles/globals.css'

// Before the first render: the browser may offer installation right away.
captureInstallPrompt()
// Files the system opened with the installed app: kept until the workspace takes them.
listenForLaunchedFiles()
// Offline cache and update detection. Never blocks or breaks local editing.
startServiceWorker()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
