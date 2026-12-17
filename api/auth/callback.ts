import { handleCallback } from '../../server/auth/handlers.js'

/** Vercel Function (Node.js runtime, Web Request/Response). Logic and tests: server/auth/handlers.ts. */
export function GET(request: Request): Promise<Response> {
  return handleCallback(request, { env: process.env })
}
