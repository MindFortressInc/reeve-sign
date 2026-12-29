import { createRequestHandler, type ServerBuild } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAllowedActionOrigins } from './allowed-action-origins';

/**
 * nginx ends TLS and proxies plain http with the public `Host`, so `request.url`
 * is `http://` while the browser sends an `https://` origin.
 */
const postForm = async (path: string, origin: string) => {
  const build = {
    entry: { module: { default: () => new Response('page') } },
    routes: { form: { id: 'form', path: 'form', module: { default: () => null, action: () => null } } },
    assets: { entry: { imports: [], module: '' }, routes: {}, url: '', version: '1' },
    future: {},
    ssr: true,
    prerender: [],
    routeDiscovery: { mode: 'initial' },
    allowedActionOrigins: getAllowedActionOrigins(),
  } as unknown as ServerBuild;

  const response = await createRequestHandler(
    build,
    'production',
  )(
    new Request(`http://sign.example.com${path}`, {
      method: 'POST',
      headers: { origin },
      body: new URLSearchParams({ accepted: 'true' }),
    }),
  );

  return response.status;
};

describe('getAllowedActionOrigins', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_WEBAPP_URL', 'https://sign.example.com');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    '/form',
    '/form.data',
  ])('accepts a form post to %s from the app itself behind the TLS proxy', async (path) => {
    expect(await postForm(path, 'https://sign.example.com')).toBe(200);
  });

  it.each(['/form', '/form.data'])('still refuses a form post to %s from another site', async (path) => {
    expect(await postForm(path, 'https://evil.example')).toBe(400);
  });
});
