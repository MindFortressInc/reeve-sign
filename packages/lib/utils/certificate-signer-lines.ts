import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { Envelope, Recipient } from '@prisma/client';
import { RecipientDeliveryChannel, RecipientRole, SigningStatus } from '@prisma/client';
import { match } from 'ts-pattern';

import type { TDocumentAuth, TRecipientAccessAuthTypes } from '../types/document-auth';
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
 * code is "No verification" too, never "Text code". So is a recipient whose
 * access auth was never passed: a CC, or a signer still pending when another
 * signer rejected the document.
 *
 * Shared by both certificate renderers (Konva and the htmltopdf route).
 */
export type CertificateSignerLines = {
  reached: string;
  verified: string;
};

type Translate = (descriptor: MessageDescriptor) => string;

type GetCertificateSignerLinesOptions = {
  recipient: Pick<
    Recipient,
    'email' | 'authOptions' | 'deliveryChannel' | 'deliveryDestination' | 'role' | 'signingStatus'
  >;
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

/** Strongest first: the certificate names the strongest access method the recipient passed. */
const ACCESS_AUTH_PRECEDENCE: TRecipientAccessAuthTypes[] = ['ACCOUNT', 'TWO_FACTOR_AUTH', 'SMS_CODE'];

/**
 * Whether the recipient got past this access method. The server checks ACCOUNT
 * and SMS_CODE on both completing and rejecting, 2FA only on completing. Sealing
 * marks every CC as SIGNED, so a CC's status proves nothing.
 */
const hasPassedAccessAuth = (
  method: TRecipientAccessAuthTypes,
  { role, signingStatus }: Pick<Recipient, 'role' | 'signingStatus'>,
) => {
  if (role === RecipientRole.CC) {
    return false;
  }

  return (
    signingStatus === SigningStatus.SIGNED || (signingStatus === SigningStatus.REJECTED && method !== 'TWO_FACTOR_AUTH')
  );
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

  if (derivedRecipientAccessAuth.length > 0) {
    const passedAccessAuth = ACCESS_AUTH_PRECEDENCE.find(
      (method) => derivedRecipientAccessAuth.includes(method) && hasPassedAccessAuth(method, recipient),
    );

    const verified = match(passedAccessAuth)
      .with('ACCOUNT', () => translate(msg`Account Authentication`))
      .with('TWO_FACTOR_AUTH', () => translate(msg`Two-Factor Authentication`))
      .with('SMS_CODE', () => translate(msg`Text code`))
      .with(undefined, () => translate(msg`No verification`))
      .exhaustive();

    return { reached, verified };
  }

  const verified = channel === RecipientDeliveryChannel.EMAIL ? translate(msg`Email`) : translate(msg`No verification`);

  return { reached, verified };
};
