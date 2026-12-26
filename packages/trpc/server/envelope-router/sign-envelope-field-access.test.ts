import { DocumentStatus, FieldType, RecipientRole, SigningStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-21710: the V2 field route checks the recipient's access auth before it takes
// the envelope lock, and again against the policy it reads under the lock. The
// access check is the real one; the database is stubbed, and the read right after
// the second check is a sentinel, so a test can tell the route got past it.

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
      user: { findFirst: vi.fn() },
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
const ACCOUNT_REQUIRED = { globalAccessAuth: ['ACCOUNT'], globalActionAuth: [] };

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

describe('envelope.field.sign access auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    recipientFindFirstMock.mockResolvedValue({ ...recipient, envelope });
    fieldFindFirstMock.mockResolvedValue({ id: 9, type: FieldType.TEXT, envelope, recipient });
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });
    txMock.user.findFirst.mockResolvedValue({ id: RECIPIENT_USER_ID });
    txMock.envelope.findUniqueOrThrow.mockResolvedValue({ ...envelope, authOptions: ACCOUNT_REQUIRED });
    txMock.recipient.findUniqueOrThrow.mockResolvedValue(recipient);
    lockedFieldsMock.mockRejectedValue(new Error(SENTINEL));
  });

  it('a caller without the required account is refused before the envelope is locked', async () => {
    recipientFindFirstMock.mockResolvedValue({ ...recipient, envelope: { authOptions: ACCOUNT_REQUIRED } });

    await expect(signAs(null)).rejects.toMatchObject({ cause: { code: 'UNAUTHORIZED' } });
    expect(txMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('an account requirement added while waiting for the lock is enforced', async () => {
    for (const userId of [null, RECIPIENT_USER_ID + 1]) {
      await expect(signAs(userId)).rejects.toMatchObject({ cause: { code: 'UNAUTHORIZED' } });
    }

    expect(lockedFieldsMock).not.toHaveBeenCalled();

    await expect(signAs(RECIPIENT_USER_ID)).rejects.toThrow(SENTINEL);
    expect(userFindFirstMock).not.toHaveBeenCalled();
  });

  it('a recipient email changed while waiting for the lock revokes the old account', async () => {
    recipientFindFirstMock.mockResolvedValue({ ...recipient, envelope: { ...envelope, authOptions: ACCOUNT_REQUIRED } });
    txMock.recipient.findUniqueOrThrow.mockResolvedValue({ ...recipient, email: 'replacement@example.com' });

    const findAccount = ({ where: { email } }: { where: { email: string } }) =>
      email === recipient.email ? { id: RECIPIENT_USER_ID } : null;

    userFindFirstMock.mockImplementation(findAccount);
    txMock.user.findFirst.mockImplementation(findAccount);

    await expect(signAs(RECIPIENT_USER_ID)).rejects.toMatchObject({ cause: { code: 'UNAUTHORIZED' } });
    expect(lockedFieldsMock).not.toHaveBeenCalled();
  });
});
