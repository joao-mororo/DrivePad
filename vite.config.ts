/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { NAVIGATE_FALLBACK_DENYLIST } from './src/services/pwa/navigationDenylist.ts'

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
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
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // App shell only: everything needed to start offline. Nothing from Google is
        // cached (no runtimeCaching): OAuth, the GIS script and Drive API calls always
        // go straight to the network and are never seen by the cache.
        // (The manifest itself is added by the plugin.)
        globPatterns: ['**/*.{html,js,css,svg,png,ico,woff2}'],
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
