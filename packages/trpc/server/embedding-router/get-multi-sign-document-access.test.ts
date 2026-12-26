import { DocumentStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-21702: the multi-sign embed's document query enforces every access method
// the recipient has, not the text code alone. The access check is the real one;
// the database, the pass cookie and the reads after the check are stubbed, and
// `viewedDocument` is a sentinel so a test can tell the query got past the check.

const { envelopeFindFirstOrThrowMock, recipientFindFirstMock, userFindFirstMock, hasPassMock, viewedDocumentMock } =
  vi.hoisted(() => ({
    envelopeFindFirstOrThrowMock: vi.fn(),
    recipientFindFirstMock: vi.fn(),
    userFindFirstMock: vi.fn(),
    hasPassMock: vi.fn(),
    viewedDocumentMock: vi.fn(),
  }));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findFirstOrThrow: envelopeFindFirstOrThrowMock },
    recipient: { findFirst: recipientFindFirstMock },
    user: { findFirst: userFindFirstMock },
  },
}));
vi.mock('hono/context-storage', () => ({ tryGetContext: () => ({ req: { header: () => hasPassMock() } }) }));
vi.mock('@documenso/lib/server-only/document/viewed-document', () => ({ viewedDocument: viewedDocumentMock }));
vi.mock('@documenso/lib/server-only/field/get-fields-for-token', () => ({ getFieldsForToken: vi.fn(async () => []) }));
vi.mock('@documenso/lib/server-only/field/get-completed-fields-for-token', () => ({
  getCompletedFieldsForToken: vi.fn(async () => []),
}));
vi.mock('@documenso/lib/server-only/recipient/get-recipient-by-token', () => ({
  getRecipientByToken: vi.fn(async () => recipientFindFirstMock()),
}));

const { getTextCodePassCookieName, mintTextCodePass } = await import(
  '@documenso/lib/server-only/recipient/text-code-pass'
);
const { createCallerFactory, router } = await import('../trpc');
const { getMultiSignDocumentRoute } = await import('./get-multi-sign-document');

const SENTINEL = 'got past the access check';
const OWNER_ID = 1;
const RECIPIENT_USER_ID = 42;

const createCaller = createCallerFactory(router({ getMultiSignDocument: getMultiSignDocumentRoute }));
const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };

const callAs = async (userId: number | null) =>
  await createCaller({
    logger: logger as never,
    session: userId ? ({ id: 'session' } as never) : null,
    user: userId ? ({ id: userId, email: 'user@example.com', name: 'User' } as never) : null,
    teamId: undefined,
    req: new Request('http://localhost/api/trpc'),
    res: new Response(),
    metadata: { requestMetadata: {}, source: 'app', auth: null },
  } as never).getMultiSignDocument({ token: 'signer-token' });

const recipientWith = (
  accessAuth: string[],
  { hasPass, completedAt = null }: { hasPass: boolean; completedAt?: Date | null },
) => {
  const recipient = {
    id: 7,
    envelopeId: 'envelope_1',
    token: 'signer-token',
    email: 'signer@example.com',
    authOptions: { accessAuth, actionAuth: [] },
  };

  const envelope = {
    id: 'envelope_1',
    secondaryId: 'document_1',
    status: completedAt ? DocumentStatus.COMPLETED : DocumentStatus.PENDING,
    completedAt,
    userId: OWNER_ID,
    authOptions: null,
    user: { id: OWNER_ID, email: 'sender@example.com', name: 'Sender' },
    recipients: [recipient],
    envelopeItems: [{ documentData: { id: 'data_1' } }],
  };

  recipientFindFirstMock.mockResolvedValue({ ...recipient, envelope });
  envelopeFindFirstOrThrowMock.mockResolvedValue(envelope);
  hasPassMock.mockReturnValue(
    hasPass ? `${getTextCodePassCookieName(recipient.id)}=${mintTextCodePass(recipient)}` : undefined,
  );
};

describe('getMultiSignDocument access auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXTAUTH_SECRET', 'multi-sign-test-secret');
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });
    viewedDocumentMock.mockRejectedValue(new Error(SENTINEL));
  });

  const refused = { code: 'UNAUTHORIZED' };

  const expectRefused = async (promise: Promise<unknown>) => {
    await expect(promise).rejects.toMatchObject({ cause: refused });
    expect(viewedDocumentMock).not.toHaveBeenCalled();
  };

  const expectOpened = async (promise: Promise<unknown>) => {
    await expect(promise).rejects.toThrow();
    expect(viewedDocumentMock).toHaveBeenCalledOnce();
  };

  it('text code alone: refused without the pass, opens with it', async () => {
    recipientWith(['SMS_CODE'], { hasPass: false });
    await expectRefused(callAs(null));

    recipientWith(['SMS_CODE'], { hasPass: true });
    await expectOpened(callAs(null));
  });

  it('text code and account: the pass alone does not open it, nor does another account', async () => {
    recipientWith(['SMS_CODE', 'ACCOUNT'], { hasPass: true });

    await expectRefused(callAs(null));
    await expectRefused(callAs(RECIPIENT_USER_ID + 1));
    await expectOpened(callAs(RECIPIENT_USER_ID));
  });

  it('2FA still opens here: its code is checked at completion', async () => {
    recipientWith(['TWO_FACTOR_AUTH'], { hasPass: false });

    await expectOpened(callAs(null));
  });

  it('DEV-15840: 7 days after completion a stranger is refused and the owner is not', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const strangerId = OWNER_ID + 1;

    recipientWith([], { hasPass: false, completedAt: new Date(Date.now() - 6 * DAY_MS) });
    await expectOpened(callAs(null));
    viewedDocumentMock.mockClear();

    recipientWith([], { hasPass: false, completedAt: new Date(Date.now() - 8 * DAY_MS) });

    for (const userId of [null, strangerId]) {
      await expect(callAs(userId)).rejects.toMatchObject({ cause: { code: 'NOT_FOUND' } });
    }

    expect(viewedDocumentMock).not.toHaveBeenCalled();
    await expectOpened(callAs(OWNER_ID));
  });
});
