import { EnvelopeType, WebhookTriggerEvents } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { generateSampleWebhookPayload } from '../server-only/webhooks/trigger/generate-sample-data';
import { mapEnvelopeToWebhookDocumentPayload, ZWebhookDocumentSchema } from './webhook-payload';

/**
 * DEV-23877: a signing token signs as its recipient, so no webhook body may
 * carry one.
 */

const TOKEN = 'live-signing-token';

const now = new Date('2026-12-28T12:00:00.000Z');

/** Every recipient field a webhook carries, other than the two IDs that depend on the envelope type. */
const recipient = {
  id: 52,
  email: 'signer@example.com',
  name: 'Signer',
  documentDeletedAt: null,
  expiresAt: now,
  expirationNotifiedAt: null,
  signedAt: now,
  authOptions: { accessAuth: [], actionAuth: [] },
  signingOrder: 1,
  rejectionReason: null,
  role: 'SIGNER',
  readStatus: 'OPENED',
  signingStatus: 'SIGNED',
  sendStatus: 'SENT',
};

const envelopeFor = (type: EnvelopeType) =>
  ({
    type,
    secondaryId: type === EnvelopeType.TEMPLATE ? 'template_10' : 'document_10',
    externalId: null,
    userId: 1,
    authOptions: null,
    formValues: null,
    visibility: 'EVERYONE',
    title: 'contract.pdf',
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    deletedAt: null,
    teamId: 7,
    templateId: null,
    source: 'DOCUMENT',
    documentMeta: null,
    recipients: [{ ...recipient, token: TOKEN }],
  }) as unknown as Parameters<typeof mapEnvelopeToWebhookDocumentPayload>[0];

describe.each(Object.values(WebhookTriggerEvents))('%s', (event) => {
  it('leaves the signing token out and keeps every other recipient field', () => {
    const isTemplate = event.startsWith('TEMPLATE_') && event !== WebhookTriggerEvents.TEMPLATE_USED;

    const payload = ZWebhookDocumentSchema.parse(
      mapEnvelopeToWebhookDocumentPayload(envelopeFor(isTemplate ? EnvelopeType.TEMPLATE : EnvelopeType.DOCUMENT)),
    );

    const expected = [{ ...recipient, documentId: isTemplate ? null : 10, templateId: isTemplate ? 10 : null }];

    expect(JSON.stringify(payload)).not.toContain(TOKEN);
    expect(payload.recipients).toStrictEqual(expected);
    expect(payload.Recipient).toStrictEqual(expected);
  });

  it('sends a test payload without a token', () => {
    const { payload } = generateSampleWebhookPayload(event, 'https://example.com/hook');

    for (const sampleRecipient of [...payload.recipients, ...payload.Recipient]) {
      expect(sampleRecipient).not.toHaveProperty('token');
    }
  });
});
