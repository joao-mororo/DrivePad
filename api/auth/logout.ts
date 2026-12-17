import { handleLogout } from '../../server/auth/handlers.js'

/** Vercel Function (Node.js runtime, Web Request/Response). Logic and tests: server/auth/handlers.ts. */
export function POST(request: Request): Promise<Response> {
  return handleLogout(request, { env: process.env })
}
