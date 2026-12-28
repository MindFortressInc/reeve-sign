import { setupI18n } from '@lingui/core';
import {
  DocumentDistributionMethod,
  DocumentSource,
  DocumentStatus,
  OrganisationType,
  RecipientRole,
  SendStatus,
  SigningStatus,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-17161: with no custom subject, every invite and reminder used to share
// one generic subject ("Sulu invited you to sign a document"), so a recipient
// of several envelopes could not tell them apart in the inbox. The default
// subject must name the document; an explicit subject still wins. These run
// the real send / scheduled-reminder / resend subject builders with only I/O
// mocked.

const { prismaMock, sendMailMock, getEmailContextMock } = vi.hoisted(() => ({
  prismaMock: {
    envelope: { findFirstOrThrow: vi.fn(), findUnique: vi.fn() },
    user: { findFirstOrThrow: vi.fn() },
    recipient: { findFirstOrThrow: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    documentAuditLog: { create: vi.fn() },
  },
  sendMailMock: vi.fn(),
  getEmailContextMock: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({ prisma: prismaMock }));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: sendMailMock } }));
vi.mock('../../../server-only/email/get-email-context', () => ({ getEmailContext: getEmailContextMock }));
vi.mock('../../../server-only/envelope/get-envelope-by-id', () => ({
  getEnvelopeWhereInput: vi.fn(async () => ({ envelopeWhereInput: { id: 'envelope_1' } })),
}));
vi.mock('../../../server-only/webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('../../../types/webhook-payload', () => ({
  mapEnvelopeToWebhookDocumentPayload: vi.fn(),
  ZWebhookDocumentSchema: { parse: vi.fn() },
}));
vi.mock('../../../server-only/recipient/update-recipient-next-reminder', () => ({
  updateRecipientNextReminder: vi.fn(),
}));
// Compiled translation catalogs are a build artefact; the source-language
// message descriptors render identically without them. Other languages compile
// their web.po on import, through the lingui() plugin in vitest.config.ts.
vi.mock('../../../client-only/providers/i18n-server', () => ({
  getI18nInstance: async (lang = 'en') => {
    const { messages } = lang === 'en' ? { messages: {} } : await import(`../../../translations/${lang}/web.po`);

    const i18n = setupI18n({ locale: lang, messages: { [lang]: messages } });
    i18n.activate(lang);

    return i18n;
  },
}));

const { run: runSendSigningEmail } = await import('./send-signing-email.handler');
const { run: runSigningReminder } = await import('../internal/process-signing-reminder.handler');
const { resendDocument } = await import('../../../server-only/document/resend-document');

const SENDER = { id: 77, email: 'matt@mindfortress.com', name: 'Matt Rhodes' };

const RECIPIENT = {
  id: 5,
  email: 'nathan@example.com',
  name: 'Nathan',
  token: 'recipient-token',
  role: RecipientRole.SIGNER as RecipientRole,
  signingStatus: SigningStatus.NOT_SIGNED,
  sendStatus: SendStatus.SENT,
  sentAt: null,
  expiresAt: null,
  authOptions: null,
};

const TEAM = { name: 'Sulu', teamEmail: null, organisation: { url: 'sulu' } };

const emailContext = (organisationType: OrganisationType, emailLanguage = 'en', includeSenderDetails = true) => ({
  branding: undefined,
  emailLanguage,
  settings: { includeSenderDetails },
  organisationType,
  senderEmail: { name: 'Reeve', address: 'noreply@sign.meetreeve.com' },
  replyToEmail: undefined,
});

const buildEnvelope = ({
  title = 'NDA',
  subject = null as string | null,
  source = DocumentSource.DOCUMENT as DocumentSource,
  recipient = RECIPIENT,
} = {}) => ({
  id: 'envelope_1',
  secondaryId: 'document_42',
  userId: SENDER.id,
  teamId: 6,
  title,
  status: DocumentStatus.PENDING,
  source,
  internalVersion: 1,
  recipients: [recipient],
  fields: [],
  team: TEAM,
  user: SENDER,
  documentMeta: {
    emailSettings: null,
    distributionMethod: DocumentDistributionMethod.EMAIL,
    message: null,
    subject,
  },
});

const sentSubject = () => {
  expect(sendMailMock).toHaveBeenCalledTimes(1);

  return String(sendMailMock.mock.calls[0][0].subject);
};

const io = {
  runTask: async (_key: string, fn: () => Promise<unknown>) => await fn(),
  logger: { info: vi.fn(), warn: vi.fn() },
} as never;

const sendInvite = async (envelope: ReturnType<typeof buildEnvelope>, recipient = RECIPIENT) => {
  prismaMock.envelope.findFirstOrThrow.mockResolvedValue(envelope);
  prismaMock.recipient.findFirstOrThrow.mockResolvedValue(recipient);

  await runSendSigningEmail({
    payload: { userId: SENDER.id, documentId: 42, recipientId: recipient.id, requestMetadata: undefined } as never,
    io,
  });

  return sentSubject();
};

const sendReminder = async (envelope: ReturnType<typeof buildEnvelope>, recipient = RECIPIENT) => {
  prismaMock.recipient.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.recipient.findFirst.mockResolvedValue({ ...recipient, envelope });

  await runSigningReminder({ payload: { recipientId: recipient.id }, io });

  return sentSubject();
};

const resend = async (envelope: ReturnType<typeof buildEnvelope>) => {
  prismaMock.envelope.findUnique.mockResolvedValue(envelope);

  await resendDocument({
    id: { type: 'envelopeId', id: envelope.id },
    userId: SENDER.id,
    teamId: envelope.teamId,
    recipients: [RECIPIENT.id],
    requestMetadata: { requestMetadata: {}, source: 'apiV2', auth: 'api' } as never,
  });

  return sentSubject();
};

describe('signing email default subject names the document (DEV-17161)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.findFirstOrThrow.mockResolvedValue(SENDER);
    getEmailContextMock.mockResolvedValue(emailContext(OrganisationType.ORGANISATION));
  });

  describe('initial invite', () => {
    it('organisation default includes the title, so two envelopes are distinguishable', async () => {
      expect(await sendInvite(buildEnvelope({ title: 'Lease 59' }))).toBe(
        'Sulu invited you to sign the document "Lease 59"',
      );

      vi.clearAllMocks();
      prismaMock.user.findFirstOrThrow.mockResolvedValue(SENDER);
      getEmailContextMock.mockResolvedValue(emailContext(OrganisationType.ORGANISATION));

      expect(await sendInvite(buildEnvelope({ title: 'Lease 60' }))).toBe(
        'Sulu invited you to sign the document "Lease 60"',
      );
    });

    it('organisation default wins over the direct-template branch', async () => {
      expect(await sendInvite(buildEnvelope({ source: DocumentSource.TEMPLATE_DIRECT_LINK }))).toBe(
        'Sulu invited you to sign the document "NDA"',
      );
    });

    it('personal defaults include the title', async () => {
      getEmailContextMock.mockResolvedValue(emailContext(OrganisationType.PERSONAL));

      expect(await sendInvite(buildEnvelope())).toBe('Please sign the document "NDA"');
    });

    it('personal self-signer default includes the title', async () => {
      getEmailContextMock.mockResolvedValue(emailContext(OrganisationType.PERSONAL));

      expect(await sendInvite(buildEnvelope(), { ...RECIPIENT, email: SENDER.email })).toBe(
        'Please sign your document "NDA"',
      );
    });

    it('personal direct-template default includes the title', async () => {
      getEmailContextMock.mockResolvedValue(emailContext(OrganisationType.PERSONAL));

      expect(await sendInvite(buildEnvelope({ source: DocumentSource.TEMPLATE_DIRECT_LINK }))).toBe(
        'Please sign the document "NDA" created by your direct template',
      );
    });

    it('a title containing braces is not treated as a template placeholder', async () => {
      expect(await sendInvite(buildEnvelope({ title: 'Offer {v2} for {signer.name}' }))).toBe(
        'Sulu invited you to sign the document "Offer {v2} for {signer.name}"',
      );
    });

    it('an explicit subject still overrides the default and expands placeholders', async () => {
      expect(await sendInvite(buildEnvelope({ subject: 'Sign {document.name}, {signer.name}' }))).toBe(
        'Sign NDA, Nathan',
      );
    });
  });

  describe('scheduled reminder', () => {
    it('organisation default includes the title', async () => {
      expect(await sendReminder(buildEnvelope({ title: 'Lease 59' }))).toBe(
        'Reminder: Sulu invited you to sign the document "Lease 59"',
      );
    });

    it('an explicit subject still overrides the default', async () => {
      expect(await sendReminder(buildEnvelope({ subject: 'Sign {document.name}' }))).toBe('Reminder: Sign NDA');
    });
  });

  describe('manual resend', () => {
    it('organisation default includes the title', async () => {
      expect(await resend(buildEnvelope({ title: 'Lease 59' }))).toBe(
        'Reminder: Sulu invited you to sign the document "Lease 59"',
      );
    });

    it('personal default includes the title', async () => {
      getEmailContextMock.mockResolvedValue(emailContext(OrganisationType.PERSONAL));

      expect(await resend(buildEnvelope())).toBe('Reminder: Please sign the document "NDA"');
    });

    it('an explicit subject still overrides the default', async () => {
      expect(await resend(buildEnvelope({ subject: 'Sign {document.name}' }))).toBe('Reminder: Sign NDA');
    });
  });
});

// DEV-17358: the role verb is one lowercased word per language, so wording that
// governs it ("te goedkeuren", "a firma") breaks for some role. These render the
// real nl/it/ko catalogs through the real builders and email templates.
describe('translated signing emails read correctly for every role (DEV-17358)', () => {
  const APPROVER = { ...RECIPIENT, role: RecipientRole.APPROVER };
  const SELF_APPROVER = { ...APPROVER, email: SENDER.email };

  const organisationInvite = {
    nl: (verb: string) => ({
      subject: `Sulu heeft je uitgenodigd: wil je het document "NDA" ${verb}?`,
      heading: `Matt Rhodes heeft je namens "Sulu" uitgenodigd: wil je dit document ${verb}? "NDA"`,
      preview: `uitgenodigd: wil je NDA ${verb}?`,
    }),
    it: (verb: string) => ({
      subject: `Sulu ti ha invitato – ${verb} il documento "NDA"`,
      heading: `Matt Rhodes per conto di "Sulu" ti ha invitato – ${verb} il documento "NDA"`,
      preview: `ti ha invitato – ${verb} NDA`,
    }),
    ko: (verb: string) => ({
      subject: `Sulu에서 "NDA" 문서 ${verb}을(를) 요청했습니다`,
      heading: `Matt Rhodes이(가) "Sulu"을(를) 대신하여 문서 "NDA"에 대해 귀하께 ${verb}하도록 초대했습니다`,
      preview: `대신하여 NDA 문서에 대해 귀하께 ${verb}하도록 초대했습니다.`,
    }),
  };

  const mockEmailContext = (...args: Parameters<typeof emailContext>) =>
    getEmailContextMock.mockResolvedValue(emailContext(...args));

  const sentText = () => String(sendMailMock.mock.calls[0][0].text).replace(/\s+/g, ' ');

  // Carries the inbox preview line, which the plain-text part leaves out.
  const sentHtml = () => String(sendMailMock.mock.calls[0][0].html);

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.findFirstOrThrow.mockResolvedValue(SENDER);
  });

  it.each([
    ['nl', RecipientRole.SIGNER, 'ondertekenen'],
    ['nl', RecipientRole.APPROVER, 'goedkeuren'],
    ['nl', RecipientRole.VIEWER, 'bekijken'],
    ['it', RecipientRole.SIGNER, 'firma'],
    ['it', RecipientRole.APPROVER, 'approva'],
    ['it', RecipientRole.VIEWER, 'visualizza'],
    ['ko', RecipientRole.SIGNER, '서명'],
    ['ko', RecipientRole.APPROVER, '승인'],
    ['ko', RecipientRole.VIEWER, '열람'],
  ] as const)('%s organisation invite to a %s', async (lang, role, verb) => {
    mockEmailContext(OrganisationType.ORGANISATION, lang);

    const { subject, heading, preview } = organisationInvite[lang](verb);

    expect(await sendInvite(buildEnvelope(), { ...RECIPIENT, role })).toBe(subject);
    expect(sentText()).toContain(heading);
    expect(sentHtml()).toContain(preview);
  });

  it('nl organisation invite to an ASSISTANT asks for help with the document', async () => {
    mockEmailContext(OrganisationType.ORGANISATION, 'nl');

    expect(await sendInvite(buildEnvelope(), { ...RECIPIENT, role: RecipientRole.ASSISTANT })).toBe(
      'Sulu heeft je uitgenodigd: wil je helpen bij het document "NDA"?',
    );
    expect(sentText()).toContain('uitgenodigd: wil je helpen bij dit document? "NDA"');
    expect(sentHtml()).toContain('uitgenodigd: wil je helpen bij NDA?');
  });

  it.each([
    ['nl', 'Sulu heeft je uitgenodigd: wil je dit document goedkeuren? "NDA"', 'uitgenodigd: wil je NDA goedkeuren?'],
    ['it', 'Sulu ti ha invitato – approva il documento "NDA"', 'Sulu ti ha invitato – approva NDA'],
    ['ko', 'Sulu이(가) 문서 "NDA"에 대해 귀하께 승인하도록 초대했습니다', 'Sulu이(가) 귀하께 NDA 문서의 승인을(를) 요청했습니다.'],
  ])('%s organisation invite without sender details', async (lang, heading, preview) => {
    mockEmailContext(OrganisationType.ORGANISATION, lang, false);

    await sendInvite(buildEnvelope(), APPROVER);

    expect(sentText()).toContain(heading);
    expect(sentHtml()).toContain(preview);
  });

  it('nl personal invite', async () => {
    mockEmailContext(OrganisationType.PERSONAL, 'nl');

    expect(await sendInvite(buildEnvelope(), APPROVER)).toBe('Wil je het document "NDA" goedkeuren?');
    expect(sentText()).toContain('Matt Rhodes heeft je uitgenodigd: wil je dit document goedkeuren? "NDA"');
    expect(sentText()).toContain('Matt Rhodes heeft je uitgenodigd: wil je het document "NDA" goedkeuren?');
    expect(sentHtml()).toContain('Matt Rhodes heeft je uitgenodigd: wil je NDA goedkeuren?');
  });

  it('it personal invite', async () => {
    mockEmailContext(OrganisationType.PERSONAL, 'it');

    expect(await sendInvite(buildEnvelope(), APPROVER)).toBe('Per favore approva il documento "NDA"');
    expect(sentText()).toContain('Matt Rhodes ti ha invitato – approva il documento "NDA" ');
    expect(sentText()).toContain('Matt Rhodes ti ha invitato – approva il documento "NDA".');
    expect(sentHtml()).toContain('Matt Rhodes ti ha invitato – approva NDA');
  });

  it('ko personal invite uses the role action in the preview and default message', async () => {
    mockEmailContext(OrganisationType.PERSONAL, 'ko');

    await sendInvite(buildEnvelope(), APPROVER);

    expect(sentText()).toContain('"NDA" 문서에 대해 귀하께 승인하도록 초대했습니다.');
    expect(sentHtml()).toContain('Matt Rhodes이(가) 귀하께 NDA 문서의 승인을(를) 요청했습니다.');
  });

  it.each([
    [DocumentSource.TEMPLATE_DIRECT_LINK, APPROVER, '생성된 문서에 대한 승인이(가) 필요합니다.'],
    [DocumentSource.DOCUMENT, SELF_APPROVER, '귀하가 시작한 문서 "NDA"에 대한 승인이(가) 필요합니다.'],
  ] as const)('ko personal invite uses the role action in the %s message', async (source, recipient, message) => {
    mockEmailContext(OrganisationType.PERSONAL, 'ko');

    await sendInvite(buildEnvelope({ source, recipient }), recipient);

    expect(sentText()).toContain(message);
  });

  it('nl direct-template invite', async () => {
    mockEmailContext(OrganisationType.PERSONAL, 'nl');

    expect(await sendInvite(buildEnvelope({ source: DocumentSource.TEMPLATE_DIRECT_LINK }), APPROVER)).toBe(
      'Wil je het via je directe sjabloon aangemaakte document "NDA" goedkeuren?',
    );
  });

  it('nl self-signer invite', async () => {
    mockEmailContext(OrganisationType.PERSONAL, 'nl');

    expect(await sendInvite(buildEnvelope(), SELF_APPROVER)).toBe('Wil je je document "NDA" goedkeuren?');
    expect(sentText()).toContain('Wil je je document goedkeuren? "NDA"');
    expect(sentHtml()).toContain('Wil je je document NDA goedkeuren?');
  });

  it('nl self-signer resend', async () => {
    mockEmailContext(OrganisationType.PERSONAL, 'nl');

    expect(await resend(buildEnvelope({ recipient: SELF_APPROVER }))).toBe(
      'Herinnering: wil je je document "NDA" goedkeuren?',
    );
  });

  it('nl scheduled reminder', async () => {
    mockEmailContext(OrganisationType.ORGANISATION, 'nl');

    expect(await sendReminder(buildEnvelope(), APPROVER)).toBe(
      'Herinnering: Sulu heeft je uitgenodigd – wil je het document "NDA" goedkeuren?',
    );
    expect(sentText()).toContain('Herinnering: wil je je document goedkeuren? "NDA"');
    expect(sentHtml()).toContain('Herinnering: wil je NDA goedkeuren?');
  });

  it('it scheduled reminder', async () => {
    mockEmailContext(OrganisationType.ORGANISATION, 'it');

    expect(await sendReminder(buildEnvelope(), APPROVER)).toBe(
      'Promemoria: Sulu ti ha invitato – approva il documento "NDA"',
    );
    expect(sentText()).toContain('Promemoria: per favore approva il tuo documento "NDA"');
    expect(sentHtml()).toContain('Promemoria: approva NDA');
  });
});
