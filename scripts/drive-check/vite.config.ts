import { appendFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const repo = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url))
const RESULTS = repo('node_modules/.drive-check/results.jsonl')

/** The page posts each result here. It never has tokens, IDs of the account or e-mail addresses. */
const results: Plugin = {
  name: 'drive-check-results',
  configureServer(server) {
    server.middlewares.use('/result', (request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        mkdirSync(repo('node_modules/.drive-check'), { recursive: true })
        appendFileSync(RESULTS, `${body.replaceAll('\n', ' ')}\n`)
        response.statusCode = 204
        response.end()
      })
    })
  },
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: repo('.'),
  cacheDir: repo('node_modules/.drive-check/vite'),
  plugins: [results],
  resolve: { alias: { '@': repo('src') } },
  // An origin already authorized for the app's client ID.
  // No reloading: a change in the repository must not interrupt a run halfway.
  server: { host: 'localhost', port: 5173, strictPort: true, hmr: false, watch: null, fs: { allow: [repo('.')] } },
})
