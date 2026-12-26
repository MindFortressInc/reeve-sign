/**
 * DEV-21702: a phone signer must confirm a texted code before the server shows
 * the document, accepts a field, completes or rejects, on a real Postgres.
 *
 * The real functions run against the real database: `createEnvelope` and
 * `sendDocument` (a blank-email signer with SMS_CODE), the access check the
 * signing page uses (`getEnvelopeForRecipientSigning`), the token file-route
 * check, `signFieldWithToken`, `completeDocumentWithToken`,
 * `rejectDocumentWithToken`, and the code steps behind the signing page's
 * tRPC routes (`requestTextCodeForToken` / `confirmTextCodeForToken`).
 *
 * Mock boundary (explicit): reeve-services is a stubbed `fetch` (it owns the
 * phone and the code); the request being served is a stubbed Hono context
 * whose Cookie header the test sets; `send-pending-email` and `jobs.triggerJob`
 * are mocked as in complete-document-blank-email.integration.test.ts.
 *
 * Opt-in only (RUN_DB_INTEGRATION_TESTS=true), collected by
 * vitest.db-integration.config.ts:
 *
 *   RUN_DB_INTEGRATION_TESTS=true npx dotenv -e ../../.env -- \
 *     npx vitest run --config vitest.db-integration.config.ts text-code
 */

import { readFileSync } from 'node:fs';
import { prisma } from '@documenso/prisma';
import { seedTeam } from '@documenso/prisma/seed/teams';
import { seedUser } from '@documenso/prisma/seed/users';
import {
  DocumentDataType,
  DocumentStatus,
  EnvelopeType,
  FieldType,
  RecipientDeliveryChannel,
  RecipientRole,
  SigningStatus,
} from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { tryGetContextMock } = vi.hoisted(() => ({ tryGetContextMock: vi.fn() }));

vi.mock('hono/context-storage', () => ({ tryGetContext: tryGetContextMock }));
vi.mock('../document/send-pending-email', () => ({ sendPendingEmail: vi.fn() }));
vi.mock('@documenso/lib/jobs/client', () => ({ jobs: { triggerJob: vi.fn() } }));

import { AppErrorCode } from '../../errors/app-error';
import { jobs } from '../../jobs/client';
import { mapSecondaryIdToDocumentId } from '../../utils/envelope';
import { completeDocumentWithToken } from '../document/complete-document-with-token';
import { rejectDocumentWithToken } from '../document/reject-document-with-token';
import { sendDocument } from '../document/send-document';
import { createEnvelope } from '../envelope/create-envelope';
import { getEnvelopeForRecipientSigning } from '../envelope/get-envelope-for-recipient-signing';
import { signFieldWithToken } from '../field/sign-field-with-token';
import { hasTextCodeAccessByToken } from '../recipient/text-code-pass';
import { confirmTextCodeForToken, requestTextCodeForToken } from './text-code-access';
import { TEXT_CODE_MESSAGES } from './text-code-client';

const RUN_INTEGRATION = process.env.RUN_DB_INTEGRATION_TESTS === 'true';

const REQUEST_METADATA = {
  requestMetadata: {},
  source: 'app' as const,
  auth: 'session' as const,
};

const EXAMPLE_PDF_BASE64 = readFileSync(new URL('../../../../assets/example.pdf', import.meta.url)).toString('base64');

/** The only code reeve-services accepts in this test, for whichever recipient it texted. */
const GOOD_CODE = '482913';

const fetchMock = vi.fn();

/** Stand-in for reeve-services: start always sends; confirm accepts GOOD_CODE only. */
const reeveServicesResponse = (url: URL | string, init: RequestInit) => {
  const body = JSON.parse(String(init.body));

  if (String(url).endsWith('/text-code/start')) {
    return new Response(JSON.stringify({ sent: true, expires_in_seconds: 300 }), { status: 200 });
  }

  if (body.code === '000000') {
    return new Response(JSON.stringify({ error: { code: 'text_code_expired' } }), { status: 400 });
  }

  if (body.code !== GOOD_CODE) {
    return new Response(JSON.stringify({ error: { code: 'text_code_invalid' } }), { status: 401 });
  }

  return new Response(JSON.stringify({ verified: true }), { status: 200 });
};

const reeveServices = async (url: URL | string, init: RequestInit) => Promise.resolve(reeveServicesResponse(url, init));

/** Serve the next calls as a request carrying this Cookie header (or none). */
const asBrowser = (cookieHeader: string | null) => {
  tryGetContextMock.mockReturnValue({
    req: { header: (name: string) => (name.toLowerCase() === 'cookie' ? (cookieHeader ?? undefined) : undefined) },
  });
};

/** `name=value` from a Set-Cookie value. */
const cookiePair = (setCookie: string) => setCookie.split(';')[0];

let ownerId: number;
let teamId: number;

describe.skipIf(!RUN_INTEGRATION)('text-code signer — real Postgres integration', () => {
  beforeAll(async () => {
    const { owner, team } = await seedTeam();

    ownerId = owner.id;
    teamId = team.id;
  });

  beforeEach(() => {
    vi.mocked(jobs.triggerJob).mockClear();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(reeveServices);
    vi.stubEnv('REEVE_SIGN_ADMISSION_API_URL', 'https://reeve-services.test');
    vi.stubEnv('REEVE_SHARED_HMAC_SECRET', 'integration-secret');
    asBrowser(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  type PhoneSigner = {
    name: string;
    email?: string;
    accessAuth?: Array<'SMS_CODE' | 'ACCOUNT'>;
    deliveryDestination?: string;
  };

  const createAndSend = async (signers: PhoneSigner[]) => {
    const documentData = await prisma.documentData.create({
      data: { type: DocumentDataType.BYTES_64, data: EXAMPLE_PDF_BASE64, initialData: EXAMPLE_PDF_BASE64 },
    });

    const envelope = await createEnvelope({
      userId: ownerId,
      teamId,
      internalVersion: 1,
      data: {
        type: EnvelopeType.DOCUMENT,
        title: 'Closing packet',
        envelopeItems: [{ documentDataId: documentData.id }],
        recipients: signers.map((signer, index) => ({
          email: signer.email ?? '',
          name: signer.name,
          role: RecipientRole.SIGNER,
          signingOrder: index + 1,
          accessAuth: signer.accessAuth,
          deliveryChannel: RecipientDeliveryChannel.SMS,
          deliveryDestination: signer.deliveryDestination ?? '•••• 4321',
          fields: [
            {
              type: FieldType.SIGNATURE,
              page: 1,
              positionX: 10,
              positionY: 10 + index * 10,
              width: 10,
              height: 5,
              documentDataId: documentData.id,
            },
          ],
        })),
      },
      meta: { distributionMethod: 'NONE' },
      requestMetadata: REQUEST_METADATA,
    });

    await sendDocument({
      id: { type: 'envelopeId', id: envelope.id },
      userId: ownerId,
      teamId,
      requestMetadata: REQUEST_METADATA,
    });

    const recipients = await prisma.recipient.findMany({
      where: { envelopeId: envelope.id },
      include: { fields: true },
      orderBy: { signingOrder: 'asc' },
    });

    return { envelope, recipients };
  };

  /** Confirms the code for this signer's link and returns the browser's Cookie header. */
  const passCookieFor = async (token: string) => {
    const { setCookie } = await confirmTextCodeForToken({ token, code: GOOD_CODE });

    return cookiePair(setCookie);
  };

  it('sends to a blank-email phone signer with the text code and stores only the masked phone', async () => {
    const { envelope, recipients } = await createAndSend([{ name: 'Phone Signer', accessAuth: ['SMS_CODE'] }]);
    const [signer] = recipients;

    expect((await prisma.envelope.findUniqueOrThrow({ where: { id: envelope.id } })).status).toBe(
      DocumentStatus.PENDING,
    );
    expect(signer.email).toBe('');
    expect(signer.deliveryChannel).toBe(RecipientDeliveryChannel.SMS);
    expect(signer.deliveryDestination).toBe('•••• 4321');
  });

  it('refuses a full phone number as the delivery destination', async () => {
    await expect(createAndSend([{ name: 'Leaky', deliveryDestination: '+1 555 010 4321' }])).rejects.toThrow(
      /masked phone/,
    );
  });

  it('without a confirmed code: no document, no file bytes, no field, no completion, no rejection', async () => {
    const { envelope, recipients } = await createAndSend([{ name: 'Phone Signer', accessAuth: ['SMS_CODE'] }]);
    const [signer] = recipients;
    const id = { type: 'envelopeId' as const, id: envelope.id };

    await expect(getEnvelopeForRecipientSigning({ token: signer.token })).rejects.toMatchObject({
      code: AppErrorCode.UNAUTHORIZED,
    });
    await expect(hasTextCodeAccessByToken({ token: signer.token })).resolves.toBe(false);
    await expect(
      signFieldWithToken({ token: signer.token, fieldId: signer.fields[0].id, value: 'Phone Signer' }),
    ).rejects.toMatchObject({ code: AppErrorCode.UNAUTHORIZED });
    await expect(completeDocumentWithToken({ token: signer.token, id, ...REQUEST_METADATA })).rejects.toMatchObject({
      code: AppErrorCode.UNAUTHORIZED,
    });
    await expect(
      rejectDocumentWithToken({ token: signer.token, id, reason: 'not me', ...REQUEST_METADATA }),
    ).rejects.toMatchObject({ code: AppErrorCode.UNAUTHORIZED });

    const untouched = await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id }, include: { fields: true } });

    expect(untouched.signingStatus).toBe(SigningStatus.NOT_SIGNED);
    expect(untouched.fields[0].inserted).toBe(false);
  });

  it('a wrong or expired code shows its error and sets no pass', async () => {
    const { recipients } = await createAndSend([{ name: 'Phone Signer', accessAuth: ['SMS_CODE'] }]);
    const [signer] = recipients;

    await requestTextCodeForToken({ token: signer.token });

    await expect(confirmTextCodeForToken({ token: signer.token, code: '111111' })).rejects.toMatchObject({
      userMessage: TEXT_CODE_MESSAGES.invalid,
    });
    await expect(confirmTextCodeForToken({ token: signer.token, code: '000000' })).rejects.toMatchObject({
      userMessage: TEXT_CODE_MESSAGES.expired,
    });
  });

  it('the code lane names the envelope and recipient, never a phone number', async () => {
    const { envelope, recipients } = await createAndSend([{ name: 'Phone Signer', accessAuth: ['SMS_CODE'] }]);
    const [signer] = recipients;

    await requestTextCodeForToken({ token: signer.token });
    await confirmTextCodeForToken({ token: signer.token, code: GOOD_CODE });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));

    expect(bodies[0]).toEqual({
      envelope_id: envelope.id,
      document_id: String(mapSecondaryIdToDocumentId(envelope.secondaryId)),
      recipient_id: signer.id,
    });
    expect(bodies[1]).toMatchObject({ envelope_id: envelope.id, recipient_id: signer.id, code: GOOD_CODE });
  });

  it('with a confirmed code: opens, signs and completes, and the seal is triggered', async () => {
    const { envelope, recipients } = await createAndSend([{ name: 'Phone Signer', accessAuth: ['SMS_CODE'] }]);
    const [signer] = recipients;

    asBrowser(await passCookieFor(signer.token));

    await expect(getEnvelopeForRecipientSigning({ token: signer.token })).resolves.toBeTruthy();
    await expect(hasTextCodeAccessByToken({ token: signer.token })).resolves.toBe(true);

    await signFieldWithToken({ token: signer.token, fieldId: signer.fields[0].id, value: 'Phone Signer' });
    await completeDocumentWithToken({
      token: signer.token,
      id: { type: 'envelopeId', id: envelope.id },
      ...REQUEST_METADATA,
    });

    expect((await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } })).signingStatus).toBe(
      SigningStatus.SIGNED,
    );
    expect(
      vi
        .mocked(jobs.triggerJob)
        .mock.calls.some(
          ([job]) =>
            job.name === 'internal.seal-document' &&
            (job.payload as { documentId: number }).documentId === mapSecondaryIdToDocumentId(envelope.secondaryId),
        ),
    ).toBe(true);
  });

  it('after signing, a new browser re-verifies with a fresh code to reach the signed copy', async () => {
    const { envelope, recipients } = await createAndSend([{ name: 'Phone Signer', accessAuth: ['SMS_CODE'] }]);
    const [signer] = recipients;

    asBrowser(await passCookieFor(signer.token));
    await signFieldWithToken({ token: signer.token, fieldId: signer.fields[0].id, value: 'Phone Signer' });
    await completeDocumentWithToken({
      token: signer.token,
      id: { type: 'envelopeId', id: envelope.id },
      ...REQUEST_METADATA,
    });

    // Their signing window has since closed; the signed copy stays reachable.
    await prisma.recipient.update({ where: { id: signer.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });

    asBrowser(null);
    await expect(hasTextCodeAccessByToken({ token: signer.token })).resolves.toBe(false);

    asBrowser(await passCookieFor(signer.token));
    await expect(hasTextCodeAccessByToken({ token: signer.token })).resolves.toBe(true);
  });

  it('an unsigned signer whose signing window has expired is texted no code', async () => {
    const { recipients } = await createAndSend([{ name: 'Phone Signer', accessAuth: ['SMS_CODE'] }]);
    const [signer] = recipients;

    await prisma.recipient.update({ where: { id: signer.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });

    await expect(requestTextCodeForToken({ token: signer.token })).rejects.toMatchObject({
      userMessage: 'This document is no longer available.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("recipient A's confirmed code does not open recipient B's link", async () => {
    const { recipients } = await createAndSend([
      { name: 'Signer A', accessAuth: ['SMS_CODE'], deliveryDestination: '•••• 1111' },
      { name: 'Signer B', accessAuth: ['SMS_CODE'], deliveryDestination: '•••• 2222' },
    ]);
    const [signerA, signerB] = recipients;

    const cookieA = await passCookieFor(signerA.token);

    // Even presented under B's cookie name, A's pass is refused for B.
    const valueA = cookieA.split('=').slice(1).join('=');

    asBrowser(`${cookieA}; reeve_text_code_${signerB.id}=${valueA}`);

    await expect(hasTextCodeAccessByToken({ token: signerA.token })).resolves.toBe(true);
    await expect(hasTextCodeAccessByToken({ token: signerB.token })).resolves.toBe(false);
    await expect(getEnvelopeForRecipientSigning({ token: signerB.token })).rejects.toMatchObject({
      code: AppErrorCode.UNAUTHORIZED,
    });
  });

  it('a signer who needs the text code and their account cannot finish on the code alone', async () => {
    const { user: signerUser } = await seedUser();
    const { envelope, recipients } = await createAndSend([
      { name: 'Both Checks', email: signerUser.email, accessAuth: ['SMS_CODE', 'ACCOUNT'] },
    ]);
    const [signer] = recipients;
    const id = { type: 'envelopeId' as const, id: envelope.id };

    asBrowser(await passCookieFor(signer.token));
    await signFieldWithToken({
      token: signer.token,
      fieldId: signer.fields[0].id,
      value: 'Both Checks',
      userId: signerUser.id,
    });

    // Signed out, then signed in as somebody else (the sender).
    for (const userId of [undefined, ownerId]) {
      await expect(
        completeDocumentWithToken({ token: signer.token, id, userId, ...REQUEST_METADATA }),
      ).rejects.toMatchObject({ code: AppErrorCode.UNAUTHORIZED });
      await expect(
        rejectDocumentWithToken({ token: signer.token, id, userId, reason: 'not me', ...REQUEST_METADATA }),
      ).rejects.toMatchObject({ code: AppErrorCode.UNAUTHORIZED });
    }

    expect((await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } })).signingStatus).toBe(
      SigningStatus.NOT_SIGNED,
    );

    await completeDocumentWithToken({ token: signer.token, id, userId: signerUser.id, ...REQUEST_METADATA });

    expect((await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } })).signingStatus).toBe(
      SigningStatus.SIGNED,
    );
  });

  it('an opted-out phone signer (no text code) signs with the link alone', async () => {
    const { envelope, recipients } = await createAndSend([{ name: 'Opted Out' }]);
    const [signer] = recipients;

    await signFieldWithToken({ token: signer.token, fieldId: signer.fields[0].id, value: 'Opted Out' });
    await completeDocumentWithToken({
      token: signer.token,
      id: { type: 'envelopeId', id: envelope.id },
      ...REQUEST_METADATA,
    });

    expect((await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } })).signingStatus).toBe(
      SigningStatus.SIGNED,
    );
    await expect(requestTextCodeForToken({ token: signer.token })).rejects.toMatchObject({
      code: AppErrorCode.INVALID_REQUEST,
    });
  });
});
