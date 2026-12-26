import { toFileUploadCustomText } from '@documenso/lib/types/field-file-upload';
import { DocumentStatus, FieldType, Prisma, RecipientRole, SigningStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-12082: finalizing a FILE_UPLOAD copies the object to its permanent key inside
// the route's transaction, and S3 doesn't roll back with Postgres. The database and
// S3 are stubbed; `$transaction` rejects with whatever its callback throws, as
// Prisma's does.

const { fieldFindFirstMock, recipientFindFirstMock, finalizeMock, deleteS3FileMock, txMock } = vi.hoisted(() => ({
  fieldFindFirstMock: vi.fn(),
  recipientFindFirstMock: vi.fn(),
  finalizeMock: vi.fn(),
  deleteS3FileMock: vi.fn(),
  txMock: {
    $queryRaw: vi.fn(),
    envelope: { findUniqueOrThrow: vi.fn() },
    recipient: { findUniqueOrThrow: vi.fn(), findMany: vi.fn() },
    field: { findMany: vi.fn(), update: vi.fn() },
    documentAuditLog: { create: vi.fn() },
  },
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    recipient: { findFirst: recipientFindFirstMock },
    field: { findFirst: fieldFindFirstMock },
    $transaction: async (callback: (tx: typeof txMock) => Promise<unknown>) => await callback(txMock),
  },
}));

vi.mock('@documenso/lib/server-only/field/finalize-field-file-upload', () => ({
  finalizeFieldFileUpload: finalizeMock,
}));

vi.mock('@documenso/lib/universal/upload/server-actions', () => ({
  deleteS3File: deleteS3FileMock,
}));

const { createCallerFactory, router } = await import('../trpc');
const { signEnvelopeFieldRoute } = await import('./sign-envelope-field');

const FINAL_KEY = 'field-uploads/envelope_1/9/final1/license.pdf';
const WRITE_ERROR = 'audit log write failed';

const upload = {
  key: 'field-uploads-tmp/envelope_1/9/tmp1/license.pdf',
  fileName: 'license.pdf',
  size: 1024,
  mimeType: 'application/pdf',
};

const envelope = {
  id: 'envelope_1',
  internalVersion: 2,
  status: DocumentStatus.PENDING,
  deletedAt: null,
  authOptions: null,
  documentMeta: null,
};

const recipient = {
  id: 7,
  envelopeId: envelope.id,
  token: 'signer-token',
  email: 'signer@example.com',
  name: 'Signer',
  role: RecipientRole.SIGNER,
  signingStatus: SigningStatus.NOT_SIGNED,
  authOptions: null,
};

const field = {
  id: 9,
  secondaryId: 'field_9',
  envelopeId: envelope.id,
  envelopeItemId: 'envelope_item_1',
  recipientId: recipient.id,
  type: FieldType.FILE_UPLOAD,
  page: 1,
  positionX: new Prisma.Decimal(10),
  positionY: new Prisma.Decimal(10),
  width: new Prisma.Decimal(20),
  height: new Prisma.Decimal(5),
  customText: '',
  inserted: false,
  fieldMeta: null,
};

const createCaller = createCallerFactory(router({ sign: signEnvelopeFieldRoute }));
const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };

const signUpload = async () =>
  await createCaller({
    logger: logger as never,
    session: null,
    user: null,
    teamId: undefined,
    req: new Request('http://localhost/api/trpc'),
    res: new Response(),
    metadata: { requestMetadata: {}, source: 'app', auth: null },
  } as never).sign({
    token: recipient.token,
    fieldId: field.id,
    fieldValue: { type: FieldType.FILE_UPLOAD, value: upload },
  });

describe('envelope.field.sign finalized upload cleanup', () => {
  beforeEach(() => {
    vi.resetAllMocks();

    recipientFindFirstMock.mockResolvedValue({ ...recipient, envelope });
    fieldFindFirstMock.mockResolvedValue({ ...field, envelope, recipient });
    txMock.envelope.findUniqueOrThrow.mockResolvedValue(envelope);
    txMock.recipient.findUniqueOrThrow.mockResolvedValue(recipient);
    txMock.recipient.findMany.mockResolvedValue([]);
    txMock.field.findMany.mockResolvedValue([field]);
    txMock.field.update.mockImplementation(({ data }: { data: object }) => ({ ...field, ...data, signature: null }));
    finalizeMock.mockResolvedValue(toFileUploadCustomText({ ...upload, key: FINAL_KEY }));
    deleteS3FileMock.mockResolvedValue(undefined);
  });

  it('deletes the finalized object when a later write rolls the transaction back', async () => {
    txMock.documentAuditLog.create.mockRejectedValue(new Error(WRITE_ERROR));

    await expect(signUpload()).rejects.toThrow(WRITE_ERROR);
    expect(deleteS3FileMock.mock.calls).toEqual([[FINAL_KEY]]);
  });

  it('reports the original error when the cleanup itself fails', async () => {
    txMock.documentAuditLog.create.mockRejectedValue(new Error(WRITE_ERROR));
    deleteS3FileMock.mockRejectedValue(new Error('S3 is down'));

    await expect(signUpload()).rejects.toThrow(WRITE_ERROR);
    expect(deleteS3FileMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the finalized object when the field is signed', async () => {
    const { signedField } = await signUpload();

    expect(JSON.parse(signedField.customText)).toMatchObject({ key: FINAL_KEY });
    expect(deleteS3FileMock).not.toHaveBeenCalled();
  });
});
