import { prisma } from '@documenso/prisma';

import { isDirectLinkAccountRequired } from '../../utils/document-auth';
import { isRecipientAuthorized } from '../document/is-recipient-authorized';
import { isCompletedLinkExpired } from './completed-link-access';

/**
 * DEV-23388: whether the recipient's access auth (e.g. ACCOUNT) holds for this
 * request, for routes that hold only the signing token. The signing pages check
 * it before they render, but the token file, attachment and field-file routes
 * are callable with the link alone. A boolean, so that each route refuses with
 * its own not-found answer; an unknown token is refused the same way.
 */
export const hasRecipientAccessByToken = async ({ token, userId }: { token: string; userId?: number }) => {
  const recipient = await prisma.recipient.findFirst({
    where: { token },
    select: {
      id: true,
      envelopeId: true,
      token: true,
      email: true,
      authOptions: true,
      envelope: {
        select: {
          authOptions: true,
          userId: true,
          status: true,
          completedAt: true,
          directLink: { select: { directTemplateRecipientId: true } },
        },
      },
    },
  });

  if (!recipient) {
    return false;
  }

  const { envelope } = recipient;

  // The direct link page reads the template with this placeholder recipient's token.
  if (envelope.directLink?.directTemplateRecipientId === recipient.id) {
    return (
      userId !== undefined ||
      !isDirectLinkAccountRequired({ documentAuth: envelope.authOptions, recipientAuth: recipient.authOptions })
    );
  }

  // DEV-15772: past the 7-day window the completed page opens for the owner, who
  // is not the recipient.
  if (userId === envelope.userId && isCompletedLinkExpired(envelope)) {
    return true;
  }

  return await isRecipientAuthorized({
    type: 'ACCESS',
    documentAuthOptions: envelope.authOptions,
    recipient,
    userId,
  });
};
