import { handleRevoke } from '../../server/auth/handlers.js'

/** Vercel Function (Node.js runtime, Web Request/Response). Logic and tests: server/auth/handlers.ts. */
export function POST(request: Request): Promise<Response> {
  return handleRevoke(request, { env: process.env })
}
