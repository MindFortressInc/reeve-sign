import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { Envelope, Recipient } from '@prisma/client';
import { RecipientDeliveryChannel } from '@prisma/client';
import { match } from 'ts-pattern';

import type { TDocumentAuth } from '../types/document-auth';
import { extractDocumentAuthMethods } from './document-auth';

/**
 * DEV-21702: the two lines the signing certificate prints under each signer's
 * name: how the signing link reached them, and how they were verified.
 *
 *   Reached:  jane@example.com | Text · •••• 4321 | Slack DM to @jane (Acme) | Link given by sender
 *   Verified: Email | Text code | No verification | <the stronger auth used>
 *
 * Slack and link-only signers are "No verification": a Slack DM proves where
 * the link went, not who opened it. A phone signer the sender opted out of the
 * code is "No verification" too, never "Text code".
 *
 * Shared by both certificate renderers (Konva and the htmltopdf route).
 */
export type CertificateSignerLines = {
  reached: string;
  verified: string;
};

type Translate = (descriptor: MessageDescriptor) => string;

type GetCertificateSignerLinesOptions = {
  recipient: Pick<Recipient, 'email' | 'authOptions' | 'deliveryChannel' | 'deliveryDestination'>;
  documentAuthOptions: Envelope['authOptions'];
  /** The action auth recorded on the signer's latest secured field, if any. */
  actionAuthMethod?: TDocumentAuth;
  translate: Translate;
};

/** A recipient created before delivery facts existed: email if they had one, else a hand-passed link. */
export const getRecipientDeliveryChannel = (
  recipient: Pick<Recipient, 'email' | 'deliveryChannel'>,
): RecipientDeliveryChannel => {
  // An EMAIL channel with no address (left blank at create) was not reached by email.
  if (recipient.deliveryChannel === RecipientDeliveryChannel.EMAIL && !recipient.email.trim()) {
    return RecipientDeliveryChannel.LINK;
  }

  if (recipient.deliveryChannel) {
    return recipient.deliveryChannel;
  }

  return recipient.email.trim() ? RecipientDeliveryChannel.EMAIL : RecipientDeliveryChannel.LINK;
};

export const getCertificateSignerLines = ({
  recipient,
  documentAuthOptions,
  actionAuthMethod,
  translate,
}: GetCertificateSignerLinesOptions): CertificateSignerLines => {
  const channel = getRecipientDeliveryChannel(recipient);
  const destination = recipient.deliveryDestination?.trim() ?? '';

  const reached = match(channel)
    .with(RecipientDeliveryChannel.EMAIL, () => recipient.email || translate(msg`Email`))
    .with(RecipientDeliveryChannel.SMS, () =>
      destination ? `${translate(msg`Text`)} · ${destination}` : translate(msg`Text`),
    )
    .with(RecipientDeliveryChannel.SLACK, () =>
      destination ? `${translate(msg`Slack DM to`)} ${destination}` : translate(msg`Slack DM`),
    )
    .with(RecipientDeliveryChannel.LINK, () => translate(msg`Link given by sender`))
    .exhaustive();

  const actionAuthLabel = match(actionAuthMethod)
    .with('ACCOUNT', () => translate(msg`Account Re-Authentication`))
    .with('TWO_FACTOR_AUTH', () => translate(msg`Two-Factor Re-Authentication`))
    .with('PASSWORD', () => translate(msg`Password Re-Authentication`))
    .with('PASSKEY', () => translate(msg`Passkey Re-Authentication`))
    .with('EXPLICIT_NONE', 'SMS_CODE', undefined, () => null)
    .exhaustive();

  if (actionAuthLabel) {
    return { reached, verified: actionAuthLabel };
  }

  const { derivedRecipientAccessAuth } = extractDocumentAuthMethods({
    documentAuth: documentAuthOptions,
    recipientAuth: recipient.authOptions,
  });

  const accessAuthLabel = match(derivedRecipientAccessAuth.at(0))
    .with('ACCOUNT', () => translate(msg`Account Authentication`))
    .with('TWO_FACTOR_AUTH', () => translate(msg`Two-Factor Authentication`))
    .with('SMS_CODE', () => translate(msg`Text code`))
    .with(undefined, () => null)
    .exhaustive();

  if (accessAuthLabel) {
    return { reached, verified: accessAuthLabel };
  }

  const verified = channel === RecipientDeliveryChannel.EMAIL ? translate(msg`Email`) : translate(msg`No verification`);

  return { reached, verified };
};
