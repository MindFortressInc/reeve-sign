import { RecipientDeliveryChannel } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { getRecipientDeliveryFactsError } from './recipient';

// DEV-21702: the fork stores how Reeve reached a signer, but never a full phone number.
describe('recipient delivery facts', () => {
  it('accepts a masked phone for SMS, and nothing else', () => {
    expect(getRecipientDeliveryFactsError({ deliveryChannel: 'SMS', deliveryDestination: '•••• 4321' })).toBeNull();
    expect(getRecipientDeliveryFactsError({ deliveryChannel: 'SMS', deliveryDestination: '+1 555 010 4321' })).toMatch(
      /masked phone/,
    );
    expect(getRecipientDeliveryFactsError({ deliveryChannel: 'SMS', deliveryDestination: '4321' })).toMatch(
      /masked phone/,
    );
  });

  it('accepts a Slack user, refuses a phone number in its place', () => {
    expect(
      getRecipientDeliveryFactsError({ deliveryChannel: 'SLACK', deliveryDestination: '@jeremy (ClearDraft)' }),
    ).toBeNull();
    for (const ok of ['@jeremy', '@jeremy.k (ClearDraft)', '@jane_doe (Acme & Co)', '@zoë (Café 2026)']) {
      expect(getRecipientDeliveryFactsError({ deliveryChannel: 'SLACK', deliveryDestination: ok })).toBeNull();
    }

    for (const bad of [
      '(555) 010-4321',
      '555/123/4567',
      '+1 555 010 4321',
      '@5550104321',
      '@jane (555 010 4321)',
      '@jane (５５５１２３４５６７)',
      'jane',
      '@jane <script>',
    ]) {
      expect(getRecipientDeliveryFactsError({ deliveryChannel: 'SLACK', deliveryDestination: bad })).toMatch(
        /not a phone number/,
      );
    }
  });

  it('refuses a destination on email and link-only recipients, and allows none anywhere', () => {
    expect(
      getRecipientDeliveryFactsError({ deliveryChannel: 'EMAIL', deliveryDestination: 'jane@example.com' }),
    ).toMatch(/only accepted for SMS and Slack/);
    expect(getRecipientDeliveryFactsError({ deliveryChannel: 'LINK', deliveryDestination: 'x' })).toMatch(
      /only accepted for SMS and Slack/,
    );

    for (const deliveryChannel of Object.values(RecipientDeliveryChannel)) {
      expect(getRecipientDeliveryFactsError({ deliveryChannel })).toBeNull();
    }
  });
});
