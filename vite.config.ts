/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { TEXT_FILE_TYPES } from './src/features/files/textFileTypes.ts'
import { NAVIGATE_FALLBACK_DENYLIST } from './src/services/pwa/navigationDenylist.ts'

/**
 * Files only reached through the import of Mermaid (diagrams, loaded on demand). They are left out of the precache so
 * that installing and updating the app stays light; the service worker keeps them once a diagram has been shown, and
 * the app then fetches the others once, so that every kind of diagram is drawn offline too.
 */
const diagramFiles = new Set<string>()
function findDiagramFiles(): Plugin {
  return {
    name: 'drivepad-diagram-files',
    apply: 'build',
    generateBundle(_, bundle) {
      diagramFiles.clear()
      const chunks = Object.values(bundle).flatMap((file) => (file.type === 'chunk' ? [file] : []))
      const isMermaid = (id: string | null) => !!id && id.replace(/\\/g, '/').includes('/node_modules/mermaid/')
      // Everything the app reaches without going through Mermaid stays in the precache.
      const app = new Set<string>()
      const visit = (fileName: string) => {
        const chunk = bundle[fileName]
        if (app.has(fileName) || !chunk || chunk.type !== 'chunk' || isMermaid(chunk.facadeModuleId)) return
        app.add(fileName)
        for (const next of [...chunk.imports, ...chunk.dynamicImports]) visit(next)
      }
      for (const chunk of chunks) if (chunk.isEntry) visit(chunk.fileName)
      for (const chunk of chunks) if (!app.has(chunk.fileName)) diagramFiles.add(chunk.fileName)
      // Read by the app after the first diagram, to keep the other kinds for offline use (src/editor/visual/mermaidRender.ts).
      this.emitFile({ type: 'asset', fileName: 'diagram-files.json', source: JSON.stringify([...diagramFiles].sort()) })
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    findDiagramFiles(),
    VitePWA({
      // The user decides when a new version is applied (never reloads while typing).
      registerType: 'prompt',
      // Registration is done by the app (src/services/pwa), not by an injected script.
      injectRegister: false,
      // Icons are already in globPatterns below; don't list them twice.
      includeManifestIcons: false,
      manifest: {
        id: '/',
        name: 'DrivePad',
        short_name: 'DrivePad',
        description: 'Minimalist notes synchronized with Google Drive.',
        lang: 'pt-BR',
        dir: 'ltr',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        // Notes are written in portrait and landscape (tablets, phone keyboards): don't lock it.
        orientation: 'any',
        theme_color: '#f3f3f3',
        background_color: '#f3f3f3',
        categories: ['productivity', 'utilities'],
        // "Abrir com DrivePad": the installed app is offered for these files by the system (Chromium on Windows,
        // macOS, Linux and ChromeOS). They reach the app through `launchQueue` (src/services/files/fileAccess.ts).
        file_handlers: [{ action: '/', accept: TEXT_FILE_TYPES }],
        // A file opened while the app is open goes to the window already there, not to a new one.
        launch_handler: { client_mode: ['focus-existing', 'auto'] },
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // App shell only: everything needed to start offline. Nothing from Google is
        // cached: OAuth, the GIS script and Drive API calls always go straight to the
        // network and are never seen by the cache.
        // (The manifest itself is added by the plugin.)
        globPatterns: ['**/*.{html,js,css,svg,png,ico,woff2}'],
        // Except Mermaid (see findDiagramFiles), which is kept below the first time it is used.
        manifestTransforms: [async (entries) => ({ manifest: entries.filter((entry) => !diagramFiles.has(entry.url)), warnings: [] })],
        // Only the app's own files with a hash in their name (never Google, never another origin): once fetched they
        // never change, so the copy kept is used from then on, also offline.
        runtimeCaching: [
          {
            urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith('/assets/') && url.pathname.endsWith('.js'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'drivepad-diagrams',
              cacheableResponse: { statuses: [200] },
              expiration: { maxEntries: 200, purgeOnQuotaError: true },
              // A module import sends Origin and a plain fetch does not; with `Vary: Origin` the copy kept by one would
              // not serve the other. The file behind a hashed name never changes.
              matchOptions: { ignoreVary: true },
            },
          },
        ],
        navigateFallback: '/index.html',
        // Files and /api/ (sign-in start and callback) are never answered with the app shell.
        navigateFallbackDenylist: NAVIGATE_FALLBACK_DENYLIST,
        cleanupOutdatedCaches: true,
        // A new worker waits until the user accepts the update (prompt mode).
        clientsClaim: false,
        skipWaiting: false,
      },
      // The service worker is off in `npm run dev` (avoids stale caches while developing).
      devOptions: { enabled: false },
    }),
  ],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'server/**/*.test.ts'],
  },
})
