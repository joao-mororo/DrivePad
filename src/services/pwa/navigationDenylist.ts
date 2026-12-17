/**
 * Navigations the service worker must never answer with the cached app shell
 * (`navigateFallback`). Workbox tests them against path + query.
 * - Files (anything with an extension).
 * - The app's server endpoints: the sign-in start and Google's callback are
 *   top-level navigations that must reach the network.
 */
export const NAVIGATE_FALLBACK_DENYLIST: RegExp[] = [/^\/api\//, /\/[^/?]+\.[^/]+$/]
