import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { getDocumentAndSenderByToken } from '@documenso/lib/server-only/document/get-document-by-token';
import { viewedDocument } from '@documenso/lib/server-only/document/viewed-document';
import { getCompletedFieldsForToken } from '@documenso/lib/server-only/field/get-completed-fields-for-token';
import { getFieldsForToken } from '@documenso/lib/server-only/field/get-fields-for-token';
import { canViewCompletedLink } from '@documenso/lib/server-only/recipient/completed-link-access';
import { getRecipientByToken } from '@documenso/lib/server-only/recipient/get-recipient-by-token';
import { assertTextCodeAccessByToken } from '@documenso/lib/server-only/recipient/text-code-pass';

import { procedure } from '../trpc';
import {
  ZGetMultiSignDocumentRequestSchema,
  ZGetMultiSignDocumentResponseSchema,
} from './get-multi-sign-document.types';

export const getMultiSignDocumentRoute = procedure
  .input(ZGetMultiSignDocumentRequestSchema)
  .output(ZGetMultiSignDocumentResponseSchema)
  .query(async ({ input, ctx: { metadata, user } }) => {
    try {
      const { token } = input;

      // DEV-21702: a text-code signer's document needs the pass from the code step.
      await assertTextCodeAccessByToken({ token });

      const [document, fields, recipient] = await Promise.all([
        // Enforces the recipient's other access methods too (an ACCOUNT needs its
        // session; 2FA is checked at completion), as the multi-sign page loader does.
        getDocumentAndSenderByToken({
          token,
          userId: user?.id,
        }).catch((error) => {
          if (error instanceof AppError && error.code === AppErrorCode.UNAUTHORIZED) {
            throw error;
          }

          return null;
        }),
        getFieldsForToken({ token }),
        getRecipientByToken({ token }).catch(() => null),
        getCompletedFieldsForToken({ token }).catch(() => []),
      ]);

      // DEV-15840: same 7-day rule as /sign/<token>/complete; documentData can hold the PDF itself.
      if (
        !document ||
        !recipient ||
        !canViewCompletedLink({
          status: document.status,
          completedAt: document.completedAt,
          sessionUser: user,
          recipientEmail: recipient.email,
          ownerId: document.userId,
        })
      ) {
        throw new AppError(AppErrorCode.NOT_FOUND, {
          message: 'Document or recipient not found',
        });
      }

      await viewedDocument({
        token,
        requestMetadata: metadata.requestMetadata,
      });

      // Transform fields to match our schema
      const transformedFields = fields.map((field) => ({
        ...field,
        recipient: {
          ...recipient,
          documentId: document.id,
          templateId: null,
        },
        documentId: document.id,
        templateId: null,
      }));

      return {
        ...document,
        folder: null,
        fields: transformedFields,
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      throw new AppError(AppErrorCode.UNKNOWN_ERROR, {
        message: 'Failed to get document details',
      });
    }
  });
