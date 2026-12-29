import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';

/**
 * React Router refuses a form post whose `Origin` differs from `request.url`,
 * scheme included. Our TLS proxy forwards plain http, so the app's own host has
 * to be named here. Every other origin is still refused.
 *
 * Not in load-context.ts: vite.config.ts loads that file, and cannot resolve
 * `@documenso/lib`.
 */
export const getAllowedActionOrigins = (): string[] => [new URL(NEXT_PUBLIC_WEBAPP_URL()).host];
