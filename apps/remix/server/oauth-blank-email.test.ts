import { validateOauth } from '@documenso/auth/server/lib/utils/handle-oauth-callback-url';
import { AppError } from '@documenso/lib/errors/app-error';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * DEV-23504: signers may have no email, so an account with a blank one could be
 * taken for any of them. Both sign-in callbacks (the shared one and the
 * organisation one) read the provider's claims through `validateOauth`.
 */

vi.mock('@documenso/prisma', () => ({ prisma: {} }));
vi.mock('@documenso/auth/server/lib/utils/authorizer', () => ({ onAuthorize: vi.fn() }));
vi.mock('@documenso/lib/server-only/user/create-user', () => ({ onCreateUserHook: vi.fn() }));

const clientOptions = {
  id: 'oidc',
  scope: ['openid', 'email', 'profile'],
  clientId: 'client-id',
  clientSecret: 'client-secret',
  wellKnownUrl: 'https://idp.example.com/.well-known/openid-configuration',
  redirectUrl: 'http://localhost:3000/api/auth/callback/oidc',
};

const app = new Hono()
  .get('/callback', async (c) => {
    const { email } = await validateOauth({ c, clientOptions });

    return c.json({ email });
  })
  .onError((err, c) => {
    const { code, message } = AppError.parseError(err);

    return c.json({ code, message }, 400);
  });

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

const signInWith = async (email: string) => {
  const claims = { email, name: 'Dana', sub: 'idp-user', email_verified: true };

  // One body for both provider calls: the discovery document and the tokens.
  const providerResponse = {
    authorization_endpoint: 'https://idp.example.com/authorize',
    token_endpoint: 'https://idp.example.com/token',
    scopes_supported: clientOptions.scope,
    token_type: 'Bearer',
    access_token: 'access-token',
    expires_in: 3600,
    id_token: `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.${encode('signature')}`,
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(providerResponse))),
  );

  const response = await app.request('/callback?code=code&state=state', {
    headers: { cookie: 'oidc_oauth_state=state; oidc_code_verifier=verifier' },
  });

  return await response.json();
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('validateOauth', () => {
  it.each(['', ' '])('refuses a sign-in whose email is "%s"', async (email) => {
    expect(await signInWith(email)).toEqual({ code: 'INVALID_REQUEST', message: 'Missing email' });
  });

  it('accepts a sign-in with an email', async () => {
    expect(await signInWith('dana@example.com')).toEqual({ email: 'dana@example.com' });
  });
});
