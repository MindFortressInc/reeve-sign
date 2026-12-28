import { DocumentDistributionMethod, RecipientRole } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-21707: the first signing email already skips a recipient with no email
// (send-signing-email.handler.ts). The reminder job must skip them too,
// instead of handing the mailer a blank address.

const { recipientUpdateManyMock, recipientFindFirstMock, auditLogCreateMock, sendMailMock, triggerWebhookMock } =
  vi.hoisted(() => ({
    recipientUpdateManyMock: vi.fn(),
    recipientFindFirstMock: vi.fn(),
    auditLogCreateMock: vi.fn(),
    sendMailMock: vi.fn(),
    triggerWebhookMock: vi.fn(),
  }));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    recipient: { updateMany: recipientUpdateManyMock, findFirst: recipientFindFirstMock },
    documentAuditLog: { create: auditLogCreateMock },
  },
}));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: sendMailMock } }));
vi.mock('@documenso/email/templates/document-reminder', () => ({ default: () => null }));
vi.mock('../../../server-only/email/get-email-context', () => ({
  getEmailContext: vi.fn().mockResolvedValue({
    branding: {},
    emailLanguage: 'en',
    organisationType: 'PERSONAL',
    senderEmail: { name: 'Reeve', address: 'noreply@example.com' },
    replyToEmail: undefined,
  }),
}));
vi.mock('../../../client-only/providers/i18n-server', () => ({
  getI18nInstance: vi.fn().mockResolvedValue({ _: (descriptor: { message?: string } | string) => String(descriptor) }),
}));
vi.mock('../../../utils/render-email-with-i18n', () => ({ renderEmailWithI18N: vi.fn().mockResolvedValue('') }));
vi.mock('../../../server-only/webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: triggerWebhookMock }));
vi.mock('../../../server-only/recipient/update-recipient-next-reminder', () => ({
  updateRecipientNextReminder: vi.fn(),
}));
vi.mock('../../../types/webhook-payload', () => ({
  mapEnvelopeToWebhookDocumentPayload: vi.fn(),
  ZWebhookDocumentSchema: { parse: vi.fn() },
}));

import { run } from './process-signing-reminder.handler';

const io = { logger: { info: vi.fn(), warn: vi.fn() } } as unknown as Parameters<typeof run>[0]['io'];

const recipientWithEmail = (email: string) => ({
  id: 7,
  name: 'Jeremy Kaufman',
  email,
  role: RecipientRole.SIGNER,
  token: 'tok',
  sentAt: null,
  envelope: {
    id: 'env_1',
    title: 'Closing packet',
    userId: 1,
    teamId: 1,
    team: { name: 'Team' },
    recipients: [],
    fields: [],
    internalVersion: 1,
    documentMeta: {
      distributionMethod: DocumentDistributionMethod.EMAIL,
      emailSettings: null,
      subject: null,
      message: null,
    },
  },
});

describe('process-signing-reminder handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recipientUpdateManyMock.mockResolvedValue({ count: 1 });
  });

  it('sends nothing to a recipient with a blank email', async () => {
    recipientFindFirstMock.mockResolvedValue(recipientWithEmail(''));

    await run({ payload: { recipientId: 7 }, io });

    expect(sendMailMock).not.toHaveBeenCalled();
    expect(auditLogCreateMock).not.toHaveBeenCalled();
    expect(triggerWebhookMock).not.toHaveBeenCalled();
  });

  it('still reminds a recipient who has an email', async () => {
    recipientFindFirstMock.mockResolvedValue(recipientWithEmail('signer@example.com'));

    await run({ payload: { recipientId: 7 }, io });

    expect(sendMailMock).toHaveBeenCalledOnce();
    expect(sendMailMock.mock.calls[0][0].to).toEqual({ name: 'Jeremy Kaufman', address: 'signer@example.com' });
  });
});
