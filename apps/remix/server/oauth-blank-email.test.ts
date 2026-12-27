import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * DEV-23504: signers may have no email, so an account with a blank one could be
 * taken for any of them. Both sign-in callbacks (the shared one and the
 * organisation one) read the provider's claims through `validateOauth`.
 */

// Same mock as server/trpc/openapi-route-shadowing.test.ts: the auth import graph
// eagerly loads compiled lingui catalogs, which CI's test job does not build.
vi.mock('@documenso/lib/client-only/providers/i18n-server', () => ({
  loadCatalog: vi.fn(async (lang: string) => ({ [lang]: {} })),
  allI18nInstances: Promise.resolve({}),
  getI18nInstance: vi.fn(async () => ({ _: (message: unknown) => message })),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: { account: { findFirst: vi.fn(async () => ({ user: { id: 1 } })) } },
}));
vi.mock('@documenso/auth/server/lib/utils/authorizer', () => ({ onAuthorize: vi.fn() }));
vi.mock('@documenso/lib/server-only/user/create-user', () => ({ createUser: vi.fn(), onCreateUserHook: vi.fn() }));

vi.mock('@documenso/auth/server/lib/utils/organisation-portal', async () => {
  const { OidcAuthOptions } = await import('@documenso/auth/server/config');

  return {
    getOrganisationAuthenticationPortalOptions: vi.fn(async () => ({
      clientOptions: OidcAuthOptions,
      organisation: { organisationAuthenticationPortal: { allowedDomains: [] } },
    })),
  };
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

const signInWith = async (path: string, email: string) => {
  vi.stubEnv('NEXT_PRIVATE_OIDC_CLIENT_ID', 'client-id');
  vi.stubEnv('NEXT_PRIVATE_OIDC_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('NEXT_PRIVATE_OIDC_WELL_KNOWN', 'https://idp.example.com/.well-known/openid-configuration');

  const claims = { email, name: 'Dana', sub: 'idp-user', email_verified: true };

  // One body for both provider calls: the discovery document and the tokens.
  const providerResponse = {
    authorization_endpoint: 'https://idp.example.com/authorize',
    token_endpoint: 'https://idp.example.com/token',
    scopes_supported: ['openid', 'email', 'profile'],
    token_type: 'Bearer',
    access_token: 'access-token',
    expires_in: 3600,
    id_token: `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.${encode('signature')}`,
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(providerResponse))),
  );

  const { auth } = await import('@documenso/auth/server');

  return await auth.request(`${path}?code=code&state=state`, {
    headers: { cookie: 'oidc_oauth_state=state; oidc_code_verifier=verifier' },
  });
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe.each(['/callback/oidc', '/callback/oidc/org/example'])('%s', (path) => {
  it.each(['', ' '])('refuses a sign-in whose email is "%s"', async (email) => {
    const response = await signInWith(path, email);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_REQUEST', message: 'Missing email' });
  });

  it('accepts a sign-in with an email', async () => {
    const response = await signInWith(path, 'dana@example.com');

    expect(response.status).toBe(302);
  });
});
