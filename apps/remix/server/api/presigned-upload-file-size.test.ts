import { tsRestHonoApp } from '@documenso/api/hono';
import { getServerLimits } from '@documenso/ee/server-only/limits/server';
import { APP_DOCUMENT_UPLOAD_SIZE_LIMIT } from '@documenso/lib/constants/app';
import { createDocumentData } from '@documenso/lib/server-only/document-data/create-document-data';
import { getApiTokenByToken } from '@documenso/lib/server-only/public-api/get-api-token-by-token';
import { megabytesToBytes } from '@documenso/lib/universal/unit-convertions';
import { getPresignPostUrl } from '@documenso/lib/universal/upload/server-actions';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HonoEnv } from '../router';
import { openApiTrpcServerHandler } from '../trpc/hono-trpc-open-api';

/**
 * DEV-13510: the three public API routes named in the ticket
 * accept an optional `fileSize`, which bounds that URL. Drives the real v1 and
 * v2 HTTP handlers and the real (offline) SigV4 presign. `createDocumentData`,
 * the first call after the presign, is made to fail so nothing past it needs
 * a DB; the assertions read the URL that was minted.
 */

// Same i18n-server mock as the other server tests: the import graph reaches
// it, and CI never compiles the lingui catalogs it eagerly imports.
vi.mock('@documenso/lib/client-only/providers/i18n-server', () => ({
  loadCatalog: vi.fn(async (lang: string) => ({ [lang]: {} })),
  allI18nInstances: Promise.resolve({}),
  getI18nInstance: vi.fn(async () => ({ _: (message: unknown) => message })),
}));

vi.mock('@documenso/lib/server-only/public-api/get-api-token-by-token', () => ({
  getApiTokenByToken: vi.fn(),
}));

vi.mock('@documenso/ee/server-only/limits/server', () => ({
  getServerLimits: vi.fn(),
}));

vi.mock('@documenso/lib/server-only/document-data/create-document-data', () => ({
  createDocumentData: vi.fn(),
}));

vi.mock('@documenso/lib/universal/upload/server-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@documenso/lib/universal/upload/server-actions')>();

  return { ...actual, getPresignPostUrl: vi.fn(actual.getPresignPostUrl) };
});

const MAX_BYTES = megabytesToBytes(APP_DOCUMENT_UPLOAD_SIZE_LIMIT);

const app = new Hono<HonoEnv>();

app.use('*', async (c, next) => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  c.set('context', {
    requestMetadata: { ipAddress: '127.0.0.1', userAgent: 'vitest' },
  } as HonoEnv['Variables']['context']);

  await next();
});

app.route('/api/v1', tsRestHonoApp);
app.use('/api/v2/*', async (c) => openApiTrpcServerHandler(c, { isBeta: false }));

const post = async (path: string, body: Record<string, unknown>) =>
  await app.request(`http://localhost:3000${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer api_test_token' },
    body: JSON.stringify(body),
  });

const getMintedUrlParams = async () => {
  expect(getPresignPostUrl).toHaveBeenCalledTimes(1);

  const { url } = await vi.mocked(getPresignPostUrl).mock.results[0].value;

  return new URL(url).searchParams;
};

beforeEach(() => {
  vi.clearAllMocks();

  vi.stubEnv('NEXTAUTH_SECRET', 'vitest-secret');
  vi.stubEnv('NEXT_PUBLIC_UPLOAD_TRANSPORT', 's3');
  vi.stubEnv('NEXT_PRIVATE_UPLOAD_ENDPOINT', 'https://account.r2.cloudflarestorage.com');
  vi.stubEnv('NEXT_PRIVATE_UPLOAD_FORCE_PATH_STYLE', 'true');
  vi.stubEnv('NEXT_PRIVATE_UPLOAD_REGION', 'auto');
  vi.stubEnv('NEXT_PRIVATE_UPLOAD_BUCKET', 'bucket');
  vi.stubEnv('NEXT_PRIVATE_UPLOAD_ACCESS_KEY_ID', 'AKIDEXAMPLE');
  vi.stubEnv('NEXT_PRIVATE_UPLOAD_SECRET_ACCESS_KEY', 'secret');

  vi.mocked(getApiTokenByToken).mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
    {
      id: 1,
      teamId: 7,
      team: { id: 7, name: 'Test Team' },
      user: { id: 3, name: 'Owner', email: 'owner@example.com', disabled: false },
    } as unknown as Awaited<ReturnType<typeof getApiTokenByToken>>,
  );
  vi.mocked(getServerLimits).mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
    { remaining: { documents: 100 } } as unknown as Awaited<ReturnType<typeof getServerLimits>>,
  );
  vi.mocked(createDocumentData).mockRejectedValue(new Error('stop after the presign'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([
  { name: 'v1 createDocument', path: '/api/v1/documents', body: { title: 'NDA', recipients: [] } },
  { name: 'v1 createTemplate', path: '/api/v1/templates', body: { title: 'NDA' } },
  { name: 'v2 createDocumentTemporary', path: '/api/v2/document/create/beta', body: { title: 'NDA' } },
])('$name upload URL', ({ path, body }) => {
  it('is bound to fileSize and expires in at most 10 minutes', async () => {
    await post(path, { ...body, fileSize: MAX_BYTES });

    const params = await getMintedUrlParams();
    const expiresIn = Number(params.get('X-Amz-Expires'));

    expect(vi.mocked(getPresignPostUrl).mock.calls[0][3]).toBe(MAX_BYTES);
    expect(params.get('X-Amz-SignedHeaders')).toBe('content-length;host');
    expect(expiresIn).toBeGreaterThan(0);
    expect(expiresIn).toBeLessThanOrEqual(600);
  });

  it('is still minted, unbounded, when fileSize is omitted', async () => {
    await post(path, body);

    const params = await getMintedUrlParams();

    expect(params.get('X-Amz-SignedHeaders')).toBe('host');
    expect(params.get('X-Amz-Expires')).toBe('3600');
  });

  it('is not minted when fileSize is over the upload limit', async () => {
    const res = await post(path, { ...body, fileSize: MAX_BYTES + 1 });

    expect(res.status).toBe(400);
    expect(getPresignPostUrl).not.toHaveBeenCalled();
  });
});

it('ignores fileSize on the deprecated v2 template endpoint', async () => {
  await post('/api/v2/template/create/beta', { title: 'NDA', fileSize: MAX_BYTES + 1 });

  const params = await getMintedUrlParams();

  expect(params.get('X-Amz-Expires')).toBe('3600');
});
