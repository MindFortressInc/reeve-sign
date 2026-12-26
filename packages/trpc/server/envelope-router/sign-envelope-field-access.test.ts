import { DocumentStatus, FieldType, RecipientRole, SigningStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-21710: the V2 field route re-checks the recipient's access auth against the
// policy it reads under the envelope lock. The access check is the real one; the
// database is stubbed, and the read right after the check is a sentinel, so a
// test can tell the route got past it. The check before the lock is covered over
// HTTP by app-tests/e2e/document-auth/access-auth.spec.ts.

const { recipientFindFirstMock, fieldFindFirstMock, userFindFirstMock, lockedFieldsMock, txMock } = vi.hoisted(() => {
  const lockedFieldsMock = vi.fn();

  return {
    recipientFindFirstMock: vi.fn(),
    fieldFindFirstMock: vi.fn(),
    userFindFirstMock: vi.fn(),
    lockedFieldsMock,
    txMock: {
      $queryRaw: vi.fn(),
      envelope: { findUniqueOrThrow: vi.fn() },
      recipient: { findUniqueOrThrow: vi.fn() },
      field: { findMany: lockedFieldsMock },
    },
  };
});

vi.mock('@documenso/prisma', () => ({
  prisma: {
    recipient: { findFirst: recipientFindFirstMock },
    field: { findFirst: fieldFindFirstMock },
    user: { findFirst: userFindFirstMock },
    $transaction: async (callback: (tx: typeof txMock) => Promise<unknown>) => await callback(txMock),
  },
}));

const { createCallerFactory, router } = await import('../trpc');
const { signEnvelopeFieldRoute } = await import('./sign-envelope-field');

const SENTINEL = 'got past the access check';
const RECIPIENT_USER_ID = 42;

const createCaller = createCallerFactory(router({ sign: signEnvelopeFieldRoute }));
const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };

const signAs = async (userId: number | null) =>
  await createCaller({
    logger: logger as never,
    session: userId ? ({ id: 'session' } as never) : null,
    user: userId ? ({ id: userId, email: 'user@example.com', name: 'User' } as never) : null,
    teamId: undefined,
    req: new Request('http://localhost/api/trpc'),
    res: new Response(),
    metadata: { requestMetadata: {}, source: 'app', auth: null },
  } as never).sign({ token: 'signer-token', fieldId: 9, fieldValue: { type: FieldType.TEXT, value: 'TEXT' } });

describe('envelope.field.sign access auth under the envelope lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    const envelope = {
      id: 'envelope_1',
      internalVersion: 2,
      status: DocumentStatus.PENDING,
      deletedAt: null,
      authOptions: null,
    };

    const recipient = {
      id: 7,
      envelopeId: envelope.id,
      token: 'signer-token',
      email: 'signer@example.com',
      role: RecipientRole.SIGNER,
      signingStatus: SigningStatus.NOT_SIGNED,
      authOptions: null,
    };

    recipientFindFirstMock.mockResolvedValue({ ...recipient, envelope });
    fieldFindFirstMock.mockResolvedValue({ id: 9, type: FieldType.TEXT, envelope, recipient });
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });

    // The sender starts requiring an account while the request waits for the lock.
    txMock.envelope.findUniqueOrThrow.mockResolvedValue({
      ...envelope,
      authOptions: { globalAccessAuth: ['ACCOUNT'], globalActionAuth: [] },
    });
    txMock.recipient.findUniqueOrThrow.mockResolvedValue(recipient);
    lockedFieldsMock.mockRejectedValue(new Error(SENTINEL));
  });

  it('an account requirement added while waiting for the lock is enforced', async () => {
    for (const userId of [null, RECIPIENT_USER_ID + 1]) {
      await expect(signAs(userId)).rejects.toMatchObject({ cause: { code: 'UNAUTHORIZED' } });
    }

    expect(lockedFieldsMock).not.toHaveBeenCalled();

    await expect(signAs(RECIPIENT_USER_ID)).rejects.toThrow(SENTINEL);
  });
});
