import { handleStart } from '../../server/auth/handlers.js'

/** Vercel Function (Node.js runtime, Web Request/Response). Logic and tests: server/auth/handlers.ts. */
export function GET(request: Request): Promise<Response> {
  return handleStart(request, { env: process.env })
}
