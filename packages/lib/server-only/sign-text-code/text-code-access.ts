import { prisma } from '@documenso/prisma';
import { DocumentStatus, EnvelopeType, SigningStatus } from '@prisma/client';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { mapSecondaryIdToDocumentId } from '../../utils/envelope';
import { isRecipientExpired } from '../../utils/recipients';
import { buildTextCodePassCookie, isTextCodeRequired, mintTextCodePass } from '../recipient/text-code-pass';
import { confirmTextCode, startTextCode } from './text-code-client';

/**
 * DEV-21702: the signing page's two text-code steps, keyed by the signing token.
 *
 * The token picks the recipient; reeve-services picks the phone from what it
 * stored for that recipient. Nothing the signer sends names a phone number, so
 * a code can only ever go to (and be checked for) the recipient the link is for.
 */
const getTextCodeRecipient = async (token: string) => {
  const recipient = await prisma.recipient.findFirst({
    where: {
      token,
      envelope: {
        type: EnvelopeType.DOCUMENT,
      },
    },
    select: {
      id: true,
      envelopeId: true,
      token: true,
      authOptions: true,
      signingStatus: true,
      expiresAt: true,
      envelope: {
        select: {
          secondaryId: true,
          status: true,
          authOptions: true,
        },
      },
    },
  });

  if (!recipient) {
    throw new AppError(AppErrorCode.NOT_FOUND, { message: 'Document not found' });
  }

  if (!isTextCodeRequired({ documentAuthOptions: recipient.envelope.authOptions, recipient })) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'A text code is not required for this document',
    });
  }

  // A signer who already signed may re-verify to open their signed copy from a
  // new browser or after the pass expired; a rejected or cancelled one may not,
  // nor an unsigned one whose signing window has closed (no code is texted).
  const isOpen =
    recipient.envelope.status === DocumentStatus.PENDING || recipient.envelope.status === DocumentStatus.COMPLETED;
  const isUnsignedAndExpired = recipient.signingStatus !== SigningStatus.SIGNED && isRecipientExpired(recipient);

  if (!isOpen || recipient.signingStatus === SigningStatus.REJECTED || isUnsignedAndExpired) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'This document is no longer available.',
      userMessage: 'This document is no longer available.',
    });
  }

  return {
    recipient,
    target: {
      envelopeId: recipient.envelopeId,
      legacyDocumentId: mapSecondaryIdToDocumentId(recipient.envelope.secondaryId),
      recipientId: recipient.id,
    },
  };
};

export const requestTextCodeForToken = async ({ token }: { token: string }) => {
  const { target } = await getTextCodeRecipient(token);

  return await startTextCode(target);
};

/**
 * Confirms the code with reeve-services, then returns the Set-Cookie value for
 * this recipient's pass. Throws (and mints nothing) on any failure.
 */
export const confirmTextCodeForToken = async ({ token, code }: { token: string; code: string }) => {
  const { recipient, target } = await getTextCodeRecipient(token);

  await confirmTextCode({ ...target, code });

  return { setCookie: buildTextCodePassCookie(recipient, mintTextCodePass(recipient)) };
};
