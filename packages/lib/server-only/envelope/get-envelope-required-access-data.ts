import { prisma } from '@documenso/prisma';
import { DocumentStatus, EnvelopeType } from '@prisma/client';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { isBlankEmail } from '../../utils/same-email';
import { getTextCodePrompt } from '../recipient/text-code-pass';

export const getEnvelopeRequiredAccessData = async ({ token }: { token: string }) => {
  const envelope = await prisma.envelope.findFirst({
    where: {
      type: EnvelopeType.DOCUMENT,
      status: {
        not: DocumentStatus.DRAFT,
      },
      recipients: {
        some: {
          token,
        },
      },
    },
    include: {
      recipients: {
        where: {
          token,
        },
      },
    },
  });

  if (!envelope) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'Envelope not found',
    });
  }

  const recipient = envelope.recipients.find((r) => r.token === token);

  if (!recipient) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'Recipient not found',
    });
  }

  // DEV-21702: a text-code signer is shown the code prompt with the masked phone
  // Reeve recorded at create, never a login wall.
  const textCode = getTextCodePrompt({ documentAuthOptions: envelope.authOptions, recipient });

  if (textCode) {
    return {
      recipientEmail: recipient.email,
      recipientHasAccount: null,
      textCode,
    } as const;
  }

  const recipientUserAccount = isBlankEmail(recipient.email)
    ? null
    : await prisma.user.findFirst({
        where: {
          email: recipient.email.toLowerCase(),
        },
        select: {
          id: true,
        },
      });

  return {
    recipientEmail: recipient.email,
    recipientHasAccount: Boolean(recipientUserAccount),
    textCode: null,
  } as const;
};
