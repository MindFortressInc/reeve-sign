import { RecipientRole } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { ZCompleteDocumentWithTokenMutationSchema } from '../recipient-router/schema';
import { ZCreateDocumentPayloadSchema } from './create-document.types';

// DEV-21707: a signer reached by text, Slack or a copied link has no email.
// `/document/create` must accept them the way `set-envelope-recipients`
// already does, and the finish dialog's optional email may be left blank.

const payloadWithRecipientEmail = (email: string) => ({
  title: 'Closing packet',
  recipients: [{ email, name: 'Jeremy Kaufman', role: RecipientRole.SIGNER }],
});

describe('document/create recipient email', () => {
  it('accepts a recipient with a blank email', () => {
    const result = ZCreateDocumentPayloadSchema.safeParse(payloadWithRecipientEmail(''));

    expect(result.success).toBe(true);
    expect(result.data?.recipients?.[0].email).toBe('');
  });

  it('still lowercases a real email', () => {
    const result = ZCreateDocumentPayloadSchema.parse(payloadWithRecipientEmail('Signer@Example.COM'));

    expect(result.recipients?.[0].email).toBe('signer@example.com');
  });

  it('still rejects an email that is not blank and not valid', () => {
    expect(ZCreateDocumentPayloadSchema.safeParse(payloadWithRecipientEmail('not-an-email')).success).toBe(false);
  });
});

describe('completeDocumentWithToken recipientOverride email', () => {
  const base = { token: 'tok', documentId: 1 };

  it('accepts a blank override email (the optional field left empty)', () => {
    const result = ZCompleteDocumentWithTokenMutationSchema.safeParse({
      ...base,
      recipientOverride: { name: 'Jeremy Kaufman', email: '' },
    });

    expect(result.success).toBe(true);
  });

  it('still rejects an invalid override email', () => {
    const result = ZCompleteDocumentWithTokenMutationSchema.safeParse({
      ...base,
      recipientOverride: { name: 'Jeremy Kaufman', email: 'nope' },
    });

    expect(result.success).toBe(false);
  });
});
