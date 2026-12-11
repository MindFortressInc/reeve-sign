import type { MessageDescriptor } from '@lingui/core';
import { RecipientDeliveryChannel } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { getCertificateSignerLines } from './certificate-signer-lines';

// The macro compiles each msg to { id, message }; the source text is enough here.
const translate = (descriptor: MessageDescriptor) => descriptor.message ?? descriptor.id;

const NO_AUTH = { accessAuth: [], actionAuth: [] };

const lines = (
  recipient: {
    email?: string;
    authOptions?: unknown;
    deliveryChannel?: RecipientDeliveryChannel | null;
    deliveryDestination?: string | null;
  },
  actionAuthMethod?: 'ACCOUNT' | 'PASSKEY' | 'TWO_FACTOR_AUTH' | 'PASSWORD' | 'EXPLICIT_NONE',
) =>
  getCertificateSignerLines({
    recipient: {
      email: recipient.email ?? '',
      authOptions: (recipient.authOptions ?? NO_AUTH) as never,
      deliveryChannel: recipient.deliveryChannel ?? null,
      deliveryDestination: recipient.deliveryDestination ?? null,
    },
    documentAuthOptions: null,
    actionAuthMethod,
    translate,
  });

describe('signing certificate lines per signer (DEV-21702)', () => {
  it('email signer: reached at the address, verified by email', () => {
    expect(lines({ email: 'jane@example.com', deliveryChannel: RecipientDeliveryChannel.EMAIL })).toEqual({
      reached: 'jane@example.com',
      verified: 'Email',
    });
  });

  it('phone signer who passed the text code: masked phone, verified by text code', () => {
    expect(
      lines({
        deliveryChannel: RecipientDeliveryChannel.SMS,
        deliveryDestination: '•••• 4321',
        authOptions: { accessAuth: ['SMS_CODE'], actionAuth: [] },
      }),
    ).toEqual({ reached: 'Text · •••• 4321', verified: 'Text code' });
  });

  it('phone signer the sender opted out of the code: never "Text code"', () => {
    expect(lines({ deliveryChannel: RecipientDeliveryChannel.SMS, deliveryDestination: '•••• 4321' })).toEqual({
      reached: 'Text · •••• 4321',
      verified: 'No verification',
    });
  });

  it('Slack signer: the DM proves where the link went, not who opened it', () => {
    expect(
      lines({ deliveryChannel: RecipientDeliveryChannel.SLACK, deliveryDestination: '@jeremy (ClearDraft)' }),
    ).toEqual({ reached: 'Slack DM to @jeremy (ClearDraft)', verified: 'No verification' });
  });

  it('link-only signer: link given by sender, no verification', () => {
    expect(lines({ deliveryChannel: RecipientDeliveryChannel.LINK })).toEqual({
      reached: 'Link given by sender',
      verified: 'No verification',
    });
  });

  it('a recipient from before delivery facts: email if they had one, else link-only (not "Email")', () => {
    expect(lines({ email: 'old@example.com' })).toEqual({ reached: 'old@example.com', verified: 'Email' });
    expect(lines({ email: '' })).toEqual({ reached: 'Link given by sender', verified: 'No verification' });
  });

  it('an EMAIL channel with a blank address is not "Email"', () => {
    expect(lines({ email: '', deliveryChannel: RecipientDeliveryChannel.EMAIL })).toEqual({
      reached: 'Link given by sender',
      verified: 'No verification',
    });
  });

  it('an explicit "no auth" override is no verification for a link-only signer', () => {
    expect(lines({ deliveryChannel: RecipientDeliveryChannel.LINK }, 'EXPLICIT_NONE').verified).toBe('No verification');
  });

  it('keeps the stronger auth a signer actually used', () => {
    expect(lines({ email: 'jane@example.com' }, 'PASSKEY').verified).toBe('Passkey Re-Authentication');
    expect(
      lines({ email: 'jane@example.com', authOptions: { accessAuth: ['ACCOUNT'], actionAuth: [] } }).verified,
    ).toBe('Account Authentication');
  });
});
