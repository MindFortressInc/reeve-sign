import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { getTextCodePassCookieName, mintTextCodePass } from '@documenso/lib/server-only/recipient/text-code-pass';
import { toFileUploadCustomText } from '@documenso/lib/types/field-file-upload';
import { findAttachmentsRoute } from '@documenso/trpc/server/envelope-router/attachment/find-attachments';
import { getEnvelopeFieldFileDownloadUrlByTokenRoute } from '@documenso/trpc/server/envelope-router/envelope-fields/get-envelope-field-file-download-url-by-token';
import { presignEnvelopeFieldFileUploadRoute } from '@documenso/trpc/server/envelope-router/envelope-fields/presign-envelope-field-file-upload';
import { getEnvelopeItemsByTokenRoute } from '@documenso/trpc/server/envelope-router/get-envelope-items-by-token';
import { createCallerFactory, router } from '@documenso/trpc/server/trpc';
import { DocumentStatus, FieldType, RecipientRole, SigningStatus } from '@prisma/client';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { filesRoute } from './api/files/files';
import type { HonoEnv } from './router';

/**
 * DEV-23388: every route that serves (or takes) document content for a signing
 * token applies the recipient's access auth, so the link alone does not open a
 * document that requires an account. Drives the real routes and the real access
 * checks; the session, the database and the storage are stubbed.
 */

const { requestCookieMock, findRecipientMock, findEnvelopeItemMock } = vi.hoisted(() => ({
  requestCookieMock: vi.fn(),
  findRecipientMock: vi.fn(),
  findEnvelopeItemMock: vi.fn(),
}));

vi.mock('@documenso/lib/client-only/providers/i18n-server', () => ({
  loadCatalog: vi.fn(async (lang: string) => ({ [lang]: {} })),
  allI18nInstances: Promise.resolve({}),
  getI18nInstance: vi.fn(async () => ({ _: (message: unknown) => message })),
}));
vi.mock('hono/context-storage', () => ({ tryGetContext: () => ({ req: { header: () => requestCookieMock() } }) }));
vi.mock('@documenso/auth/server/lib/utils/get-session', () => ({ getOptionalSession: vi.fn() }));
vi.mock('@documenso/lib/universal/upload/get-file.server', () => ({
  getFileServerSide: vi.fn(async () => new Uint8Array([0x25, 0x50, 0x44, 0x46])),
}));
vi.mock('@documenso/lib/universal/upload/server-actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@documenso/lib/universal/upload/server-actions')>()),
  getPresignGetUrl: vi.fn(async (key: string) => ({ key, url: 'https://s3.test/get' })),
  getPresignPostUrlForKey: vi.fn(async (key: string) => ({ key, url: 'https://s3.test/put' })),
}));

const SIGNER = { id: 42, email: 'signer@example.com', name: 'Signer' };
const SOMEONE_ELSE = { id: 43, email: 'other@example.com', name: 'Other' };

const TOKEN = 'signer-token';
const UNKNOWN_TOKEN = 'unknown-token';
const QR_TOKEN = 'qr_certificate';

const envelope = {
  id: 'envelope_1',
  internalVersion: 2,
  status: DocumentStatus.PENDING,
  completedAt: null,
  deletedAt: null,
  userId: 1,
  authOptions: null,
  directLink: null,
};

const recipient = {
  id: 7,
  envelopeId: envelope.id,
  token: TOKEN,
  email: SIGNER.email,
  role: RecipientRole.SIGNER,
  signingStatus: SigningStatus.NOT_SIGNED,
  envelope,
};

const envelopeItem = {
  id: 'item_1',
  envelopeId: envelope.id,
  title: 'Purchase agreement',
  order: 1,
  documentDataId: 'data_1',
  documentData: { id: 'data_1', type: 'BYTES_64', data: 'c2lnbmVk', initialData: 'aW5pdGlhbA==' },
  envelope,
};

const field = {
  id: 9,
  envelopeId: envelope.id,
  type: FieldType.FILE_UPLOAD,
  inserted: true,
  customText: toFileUploadCustomText({
    key: 'field-uploads/envelope_1/9/abc123/license.pdf',
    fileName: 'license.pdf',
    size: 1024,
    mimeType: 'application/pdf',
  }),
  fieldMeta: null,
  envelope,
  recipient,
};

type TokenWhere = { qrToken?: string; recipients?: { some: { token: string } } };

vi.mock('@documenso/prisma', () => ({
  prisma: {
    recipient: { findFirst: vi.fn(async ({ where }: { where: { token: string } }) => findRecipientMock(where.token)) },
    user: {
      findFirst: vi.fn(async ({ where }: { where: { email: string } }) =>
        [SIGNER, SOMEONE_ELSE].find((user) => user.email === where.email),
      ),
    },
    envelope: {
      findFirst: vi.fn(async ({ where }: { where: TokenWhere }) =>
        where.recipients?.some.token === TOKEN ? { ...envelope, envelopeItems: [envelopeItem] } : null,
      ),
    },
    envelopeItem: { findFirst: findEnvelopeItemMock, findUnique: findEnvelopeItemMock },
    envelopeAttachment: {
      findMany: vi.fn(async () => [{ id: 'a1', type: 'link', label: 'Disclosure', data: 'https://example.com' }]),
    },
    field: { findFirst: vi.fn(async () => field) },
  },
}));

const app = new Hono<HonoEnv>().route('/api/files', filesRoute);

const createCaller = createCallerFactory(
  router({
    findAttachments: findAttachmentsRoute,
    getItems: getEnvelopeItemsByTokenRoute,
    getFieldFile: getEnvelopeFieldFileDownloadUrlByTokenRoute,
    presignFieldFile: presignEnvelopeFieldFileUploadRoute,
  }),
);

const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };

type User = typeof SIGNER | null;
type Reply = { isOpen: boolean; answer: unknown };

const requestFile = async (path: string, user: User): Promise<Reply> => {
  vi.mocked(getOptionalSession).mockResolvedValue({ user } as never);

  const response = await app.request(`http://localhost/api/files${path}`);

  return response.status === 200
    ? { isOpen: true, answer: null }
    : { isOpen: false, answer: { status: response.status, body: await response.json() } };
};

const callProcedure = async (
  call: (caller: ReturnType<typeof createCaller>) => Promise<unknown>,
  user: User,
): Promise<Reply> => {
  const caller = createCaller({
    logger,
    session: user ? { id: 'session' } : null,
    user,
    teamId: undefined,
    req: new Request('http://localhost/api/trpc'),
    res: new Response(),
    metadata: { requestMetadata: {}, source: 'app', auth: null },
  } as never);

  return await call(caller).then(
    () => ({ isOpen: true, answer: null }),
    ({ cause }) => ({ isOpen: false, answer: { code: cause?.code, message: cause?.message } }),
  );
};

const FILE_ROUTES = [
  {
    name: 'file view',
    request: async (token: string, user: User) => await requestFile(`/token/${token}/envelopeItem/item_1`, user),
  },
  {
    name: 'file download',
    request: async (token: string, user: User) =>
      await requestFile(`/token/${token}/envelopeItem/item_1/download/signed`, user),
  },
  {
    name: 'item.pdf',
    request: async (token: string, user: User) =>
      await requestFile(`/token/${token}/envelope/envelope_1/envelopeItem/item_1/dataId/data_1/current/item.pdf`, user),
  },
];

const PROCEDURES = [
  {
    name: 'envelope.attachment.find',
    request: async (token: string, user: User) =>
      await callProcedure(async (caller) => await caller.findAttachments({ envelopeId: envelope.id, token }), user),
  },
  {
    name: 'envelope.item.getManyByToken',
    request: async (token: string, user: User) =>
      await callProcedure(
        async (caller) => await caller.getItems({ envelopeId: envelope.id, access: { type: 'recipient', token } }),
        user,
      ),
  },
  {
    name: 'envelope.field.getFileDownloadUrlByToken',
    request: async (token: string, user: User) =>
      await callProcedure(async (caller) => await caller.getFieldFile({ token, fieldId: field.id }), user),
  },
  {
    name: 'envelope.field.presignFileUpload',
    request: async (token: string, user: User) =>
      await callProcedure(
        async (caller) =>
          await caller.presignFieldFile({
            token,
            fieldId: field.id,
            fileName: 'license.pdf',
            contentType: 'application/pdf',
            fileSize: 1024,
          }),
        user,
      ),
  },
];

const recipientNeeds = (accessAuth: string[]) => {
  findRecipientMock.mockImplementation((token: string) =>
    token === TOKEN ? { ...recipient, authOptions: { accessAuth, actionAuth: [] } } : null,
  );
};

beforeEach(() => {
  vi.stubEnv('NEXTAUTH_SECRET', 'token-access-test-secret');
  requestCookieMock.mockReturnValue(undefined);
  findEnvelopeItemMock.mockImplementation(async ({ where }: { where: { envelope: TokenWhere } }) =>
    where.envelope.qrToken === QR_TOKEN || where.envelope.recipients?.some.token === TOKEN ? envelopeItem : null,
  );
});

describe.each([...FILE_ROUTES, ...PROCEDURES])('$name by signing token', ({ request }) => {
  it("needs the recipient's account when one is required, and otherwise answers as for an unknown token", async () => {
    recipientNeeds(['ACCOUNT']);

    const unknownTokenReply = await request(UNKNOWN_TOKEN, null);

    expect(unknownTokenReply.isOpen).toBe(false);
    expect(await request(TOKEN, null)).toEqual(unknownTokenReply);
    expect(await request(TOKEN, SOMEONE_ELSE)).toEqual(unknownTokenReply);

    expect(await request(TOKEN, SIGNER)).toMatchObject({ isOpen: true });
  });

  it('opens with the link alone when no account is required', async () => {
    recipientNeeds([]);

    expect(await request(TOKEN, null)).toMatchObject({ isOpen: true });
  });

  it('opens for a text-code signer with the pass alone', async () => {
    recipientNeeds(['SMS_CODE']);

    expect(await request(TOKEN, null)).toMatchObject({ isOpen: false });

    requestCookieMock.mockReturnValue(`${getTextCodePassCookieName(recipient.id)}=${mintTextCodePass(recipient)}`);

    expect(await request(TOKEN, null)).toMatchObject({ isOpen: true });
  });
});

it.each(PROCEDURES)('$name still asks a text-code signer without the pass for their code', async ({ request }) => {
  recipientNeeds(['SMS_CODE']);

  expect(await request(TOKEN, null)).toMatchObject({ answer: { code: 'UNAUTHORIZED' } });
});

it.each(FILE_ROUTES)('$name opens for a QR certificate token without an account', async ({ request }) => {
  recipientNeeds(['ACCOUNT']);

  expect(await request(QR_TOKEN, null)).toMatchObject({ isOpen: true });
});
