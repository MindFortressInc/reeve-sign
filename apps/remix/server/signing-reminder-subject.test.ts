import { setupI18n } from '@lingui/core';
import {
  DocumentDistributionMethod,
  FieldType,
  OrganisationType,
  ReadStatus,
  RecipientRole,
  SendStatus,
  SigningStatus,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-22603: runs the real scheduled-reminder job with only I/O mocked. It lives
// here, not beside the job, because CI runs this workspace's unit tests and not
// packages/lib's.

const { prismaMock, sendMailMock } = vi.hoisted(() => ({
  prismaMock: {
    recipient: { findFirst: vi.fn(), updateMany: vi.fn() },
    documentAuditLog: { create: vi.fn() },
  },
  sendMailMock: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({ prisma: prismaMock }));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: sendMailMock } }));
vi.mock('@documenso/lib/server-only/email/get-email-context', () => ({
  getEmailContext: vi.fn(async () => ({
    branding: undefined,
    emailLanguage: 'en',
    organisationType: OrganisationType.PERSONAL,
    senderEmail: { name: 'Reeve', address: 'noreply@example.com' },
    replyToEmail: undefined,
  })),
}));
vi.mock('@documenso/lib/server-only/webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('@documenso/lib/server-only/recipient/update-recipient-next-reminder', () => ({
  updateRecipientNextReminder: vi.fn(),
}));
vi.mock('@documenso/lib/types/webhook-payload', () => ({
  mapEnvelopeToWebhookDocumentPayload: vi.fn(),
  ZWebhookDocumentSchema: { parse: vi.fn() },
}));
vi.mock('@documenso/lib/client-only/providers/i18n-server', () => ({
  getI18nInstance: vi.fn(async () => {
    const i18n = setupI18n({ locale: 'en', messages: { en: {} } });
    i18n.activate('en');

    return await Promise.resolve(i18n);
  }),
}));

import { run } from '@documenso/lib/jobs/definitions/internal/process-signing-reminder.handler';

const RECIPIENT_ID = 5;

const sendReminder = async ({ inserted, subject = null }: { inserted: boolean; subject?: string | null }) => {
  prismaMock.recipient.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.recipient.findFirst.mockResolvedValue({
    id: RECIPIENT_ID,
    name: 'Ada',
    email: 'ada@example.com',
    token: 'token',
    role: RecipientRole.SIGNER,
    readStatus: ReadStatus.OPENED,
    sendStatus: SendStatus.SENT,
    signingStatus: SigningStatus.NOT_SIGNED,
    sentAt: null,
    envelope: {
      id: 'envelope_1',
      title: 'Lease 59',
      userId: 1,
      teamId: 1,
      internalVersion: 1,
      team: { name: 'Team' },
      recipients: [],
      fields: [
        { id: 1, type: FieldType.SIGNATURE, recipientId: RECIPIENT_ID, customText: '', fieldMeta: null, inserted },
      ],
      documentMeta: {
        distributionMethod: DocumentDistributionMethod.EMAIL,
        emailSettings: null,
        message: null,
        subject,
      },
    },
  });

  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const io = { logger: { info: vi.fn(), warn: vi.fn() } } as unknown as Parameters<typeof run>[0]['io'];

  await run({ payload: { recipientId: RECIPIENT_ID }, io });

  expect(sendMailMock).toHaveBeenCalledOnce();

  return sendMailMock.mock.calls[0][0];
};

describe('scheduled signing reminder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says one step is left when every field is filled in, even with a custom subject', async () => {
    const mail = await sendReminder({ inserted: true, subject: 'Sign {document.name}' });

    expect(mail.subject).toBe('One step left: finish "Lease 59"');
    expect(mail.text.replace(/\s+/g, ' ')).toContain('press Complete and confirm');
  });

  it('keeps the usual reminder while a field is still empty', async () => {
    const mail = await sendReminder({ inserted: false });

    expect(mail.subject).toBe('Reminder: Please sign the document "Lease 59"');
    expect(mail.text.replace(/\s+/g, ' ')).toContain('Continue by signing the document');
  });
});
