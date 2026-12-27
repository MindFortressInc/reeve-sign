/**
 * DEV-21707: a signer with no email takes part end to end, on a real Postgres.
 *
 * The flow under test is the one Reeve drives for a name-only signer:
 * create the envelope with a blank-email recipient (`createEnvelope`, what
 * `/api/v2/document/create` calls), send it (`sendDocument`), sign the field
 * (`signFieldWithToken`, the V1 signing route's server call), then complete
 * with no email and no override (`completeDocumentWithToken`). All four are
 * the real functions against the real database.
 *
 * Mock boundary (explicit), the same as conditional-visibility-consent's:
 * `./send-pending-email` and `jobs.triggerJob` are mocked. The seal itself
 * (`internal.seal-document`) is therefore asserted as triggered, not run:
 * sealing renders the PDF and certificate, which is outside this change.
 *
 * Opt-in only (RUN_DB_INTEGRATION_TESTS=true), collected by
 * vitest.db-integration.config.ts and excluded from the default run:
 *
 *   RUN_DB_INTEGRATION_TESTS=true npx dotenv -e ../../.env -- \
 *     npx vitest run --config vitest.db-integration.config.ts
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
  RecipientRole,
  SigningStatus,
} from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { jobs } from '../../jobs/client';
import { DOCUMENT_AUDIT_LOG_TYPE } from '../../types/document-audit-logs';
import { mapSecondaryIdToDocumentId } from '../../utils/envelope';
import { createEnvelope } from '../envelope/create-envelope';
import { signFieldWithToken } from '../field/sign-field-with-token';
import { completeDocumentWithToken } from './complete-document-with-token';
import { findDocuments } from './find-documents';
import { sendDocument } from './send-document';

const RUN_INTEGRATION = process.env.RUN_DB_INTEGRATION_TESTS === 'true';

vi.mock('./send-pending-email', () => ({ sendPendingEmail: vi.fn() }));
vi.mock('@documenso/lib/jobs/client', () => ({ jobs: { triggerJob: vi.fn() } }));

const REQUEST_METADATA = {
  requestMetadata: {},
  source: 'app' as const,
  auth: 'session' as const,
};

const EXAMPLE_PDF_BASE64 = readFileSync(new URL('../../../../assets/example.pdf', import.meta.url)).toString('base64');

let ownerId: number;
let teamId: number;

describe.skipIf(!RUN_INTEGRATION)('signer with no email — real Postgres integration', () => {
  beforeAll(async () => {
    const { owner, team } = await seedTeam();

    ownerId = owner.id;
    teamId = team.id;
  });

  beforeEach(() => {
    vi.mocked(jobs.triggerJob).mockClear();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  /** Create (blank email allowed) and send link-only (distributionMethod NONE). */
  const createAndSend = async (recipient: { email: string; name: string; accessAuth?: ['TWO_FACTOR_AUTH'] }) => {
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
        recipients: [
          {
            email: recipient.email,
            name: recipient.name,
            role: RecipientRole.SIGNER,
            accessAuth: recipient.accessAuth,
            fields: [
              {
                type: FieldType.SIGNATURE,
                page: 1,
                positionX: 10,
                positionY: 10,
                width: 10,
                height: 5,
                documentDataId: documentData.id,
              },
            ],
          },
        ],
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

    const signer = await prisma.recipient.findFirstOrThrow({
      where: { envelopeId: envelope.id },
      include: { fields: true },
    });

    return { envelope, signer };
  };

  const signAllFields = async (signer: { token: string; fields: { id: number }[] }) => {
    for (const field of signer.fields) {
      await signFieldWithToken({ token: signer.token, fieldId: field.id, value: 'Jeremy Kaufman' });
    }
  };

  const sealJobTriggeredFor = (secondaryId: string) =>
    vi
      .mocked(jobs.triggerJob)
      .mock.calls.some(
        ([job]) =>
          job.name === 'internal.seal-document' &&
          (job.payload as { documentId: number }).documentId === mapSecondaryIdToDocumentId(secondaryId),
      );

  it('creates and sends an envelope to a signer with a blank email', async () => {
    const { envelope, signer } = await createAndSend({ email: '', name: 'Jeremy Kaufman' });

    const sent = await prisma.envelope.findUniqueOrThrow({ where: { id: envelope.id } });

    expect(sent.status).toBe(DocumentStatus.PENDING);
    expect(signer.email).toBe('');
    // Link-only (distributionMethod NONE): nothing is mailed to anyone.
    expect(vi.mocked(jobs.triggerJob).mock.calls.some(([job]) => job.name === 'send.signing.requested.email')).toBe(
      false,
    );
  });

  it('lists the document for no other account, even one with a blank email', async () => {
    await createAndSend({ email: '', name: 'Jeremy Kaufman' });

    const { user } = await seedUser();

    await prisma.user.update({ where: { id: user.id }, data: { email: '' } });

    try {
      expect(await findDocuments({ userId: user.id })).toMatchObject({ data: [], count: 0 });
    } finally {
      // Emails are unique, so a blank one left behind would fail the next run.
      await prisma.user.update({ where: { id: user.id }, data: { email: user.email } });
    }
  });

  it('completes with no email and no override, and triggers the seal', async () => {
    const { envelope, signer } = await createAndSend({ email: '', name: 'Jeremy Kaufman' });

    await signAllFields(signer);

    await expect(
      completeDocumentWithToken({
        token: signer.token,
        id: { type: 'envelopeId', id: envelope.id },
        ...REQUEST_METADATA,
      }),
    ).resolves.toBeUndefined();

    const completed = await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } });

    expect(completed.signingStatus).toBe(SigningStatus.SIGNED);
    expect(completed.email).toBe('');
    expect(sealJobTriggeredFor(envelope.secondaryId)).toBe(true);
  });

  it('saves the optional email the signer gives at the end', async () => {
    const { envelope, signer } = await createAndSend({ email: '', name: 'Jeremy Kaufman' });

    await signAllFields(signer);

    await completeDocumentWithToken({
      token: signer.token,
      id: { type: 'envelopeId', id: envelope.id },
      recipientOverride: { email: 'Kaufman@Example.com' },
      ...REQUEST_METADATA,
    });

    const completed = await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } });

    expect(completed.signingStatus).toBe(SigningStatus.SIGNED);
    expect(completed.email).toBe('kaufman@example.com');

    const updateLog = await prisma.documentAuditLog.findFirst({
      where: { envelopeId: envelope.id, type: DOCUMENT_AUDIT_LOG_TYPE.RECIPIENT_UPDATED },
    });

    expect(updateLog).not.toBeNull();
    expect(sealJobTriggeredFor(envelope.secondaryId)).toBe(true);
  });

  it('leaves a signer who has an email unchanged', async () => {
    const email = `signer-${Date.now()}@test.documenso.com`;
    const { envelope, signer } = await createAndSend({ email, name: 'Has Email' });

    await signAllFields(signer);

    await completeDocumentWithToken({
      token: signer.token,
      id: { type: 'envelopeId', id: envelope.id },
      ...REQUEST_METADATA,
    });

    const completed = await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } });

    expect(completed.signingStatus).toBe(SigningStatus.SIGNED);
    expect(completed.email).toBe(email);

    const updateLog = await prisma.documentAuditLog.findFirst({
      where: { envelopeId: envelope.id, type: DOCUMENT_AUDIT_LOG_TYPE.RECIPIENT_UPDATED },
    });

    expect(updateLog).toBeNull();
  });

  it('ignores an override email for a signer who already has one', async () => {
    const email = `owner-of-link-${Date.now()}@test.documenso.com`;
    const { envelope, signer } = await createAndSend({ email, name: 'Has Email' });

    await signAllFields(signer);

    await completeDocumentWithToken({
      token: signer.token,
      id: { type: 'envelopeId', id: envelope.id },
      recipientOverride: { email: 'someone-else@example.com', name: 'Someone Else' },
      ...REQUEST_METADATA,
    });

    const completed = await prisma.recipient.findUniqueOrThrow({ where: { id: signer.id } });

    expect(completed.email).toBe(email);
    expect(completed.name).toBe('Has Email');
  });

  it('still refuses to send to a blank-email signer who has access auth', async () => {
    await expect(createAndSend({ email: '', name: 'Needs 2FA', accessAuth: ['TWO_FACTOR_AUTH'] })).rejects.toThrow(
      /requires an email because they have auth requirements/,
    );
  });
});
