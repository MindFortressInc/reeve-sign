import { prisma } from '@documenso/prisma';
import { DocumentStatus, EnvelopeType, FieldType } from '@prisma/client';
import { match } from 'ts-pattern';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { DocumentAccessAuth, DocumentAuth } from '../../types/document-auth';
import { extractDocumentAuthMethods, isDirectLinkAccountRequired } from '../../utils/document-auth';
import { presignFieldFileUpload } from '../field/presign-field-file-upload';
import { assertRateLimit } from '../rate-limit/rate-limit-middleware';
import { directTemplateFileUploadRateLimit } from '../rate-limit/rate-limits';
import { isTextCodeRequired } from '../recipient/text-code-pass';

export type PresignDirectTemplateFieldFileUploadOptions = {
  directTemplateToken: string;
  fieldId: number;
  fileName: string;
  contentType: string;
  fileSize: number;
  /** Set when the visitor is logged in — required for ACCOUNT-access templates. */
  userId?: number;
  ipAddress?: string;
};

/**
 * Mints a FILE_UPLOAD presigned PUT for a visitor of a public direct-template
 * link. There is no recipient row or session for this visitor yet (the
 * document only exists once they submit), so the link token is the only
 * credential, and anyone holding the URL has it. That makes this an
 * anonymous upload endpoint, bounded by:
 *
 * - `directTemplateFileUploadRateLimit` (per IP, and per link token), checked
 *   before any lookup so invalid tokens also spend budget;
 * - the direct recipient's own FILE_UPLOAD fields on that one template only;
 *   the tmp key is scoped to `<templateEnvelopeId>/<templateFieldId>`, and
 *   `createDocumentFromDirectTemplate` rejects any key outside that prefix;
 * - the shared upload policy in `presignFieldFileUpload` (type allowlist,
 *   size ceiling bound into the signed PUT);
 * - `finalizeFieldFileUpload` at submit time (real size/type and magic bytes);
 * - the tmp sweep, which deletes uploads that are never submitted.
 */
export const presignDirectTemplateFieldFileUpload = async ({
  directTemplateToken,
  fieldId,
  fileName,
  contentType,
  fileSize,
  userId,
  ipAddress,
}: PresignDirectTemplateFieldFileUploadOptions): Promise<{ key: string; url: string }> => {
  const rateLimitResult = await directTemplateFileUploadRateLimit.check({
    ip: ipAddress ?? 'unknown',
    identifier: directTemplateToken,
  });

  assertRateLimit(rateLimitResult);

  // Same lookup `getEnvelopeForDirectTemplateSigning` serves the page from.
  const envelope = await prisma.envelope.findFirst({
    where: {
      type: EnvelopeType.TEMPLATE,
      status: DocumentStatus.DRAFT,
      deletedAt: null,
      directLink: {
        enabled: true,
        token: directTemplateToken,
      },
    },
    select: {
      id: true,
      internalVersion: true,
      authOptions: true,
      directLink: {
        select: {
          directTemplateRecipientId: true,
        },
      },
      recipients: {
        select: {
          id: true,
          authOptions: true,
        },
      },
    },
  });

  if (!envelope?.directLink) {
    throw new AppError(AppErrorCode.NOT_FOUND, { message: 'Template not found' });
  }

  if (envelope.internalVersion !== 2) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'File uploads are only supported on version 2 templates',
    });
  }

  // DEV-21702: refuse what createDocumentFromDirectTemplate refuses: a text code on the direct recipient.
  const directRecipient = envelope.recipients.find((r) => r.id === envelope.directLink?.directTemplateRecipientId);

  if (
    directRecipient &&
    isTextCodeRequired({ documentAuthOptions: envelope.authOptions, recipient: directRecipient })
  ) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, {
      message: 'A text code cannot be required on a direct link: there is no stored phone to text.',
    });
  }

  const { derivedRecipientAccessAuth } = extractDocumentAuthMethods({
    documentAuth: envelope.authOptions,
  });

  // Refuse uploads for a submission `createDocumentFromDirectTemplate` would
  // refuse anyway. It is looser than that check on purpose: at presign time
  // the visitor has not entered the email that must match the account yet,
  // so ACCOUNT only requires being logged in here.
  const isAccessAuthValid = match(derivedRecipientAccessAuth.at(0))
    .with(DocumentAccessAuth.ACCOUNT, () => userId !== undefined)
    .with(DocumentAccessAuth.TWO_FACTOR_AUTH, () => false) // Not supported for direct templates
    .with(DocumentAuth.SMS_CODE, () => false) // DEV-21702: direct templates have no stored phone
    .with(undefined, () => true)
    .exhaustive();

  // DEV-23388: the direct recipient's own account requirement, which the gate above does not read.
  const isAccountValid =
    userId !== undefined ||
    !isDirectLinkAccountRequired({ documentAuth: envelope.authOptions, recipientAuth: directRecipient?.authOptions });

  if (!isAccessAuthValid || !isAccountValid) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, { message: 'You must be logged in' });
  }

  const field = await prisma.field.findFirst({
    where: {
      id: fieldId,
      envelopeId: envelope.id,
      recipientId: envelope.directLink.directTemplateRecipientId,
    },
  });

  if (!field) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: `Field ${fieldId} not found`,
    });
  }

  if (field.type !== FieldType.FILE_UPLOAD) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: `Field ${fieldId} is not a file upload field`,
    });
  }

  if (field.fieldMeta?.readOnly) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: `Field ${fieldId} is read only`,
    });
  }

  return await presignFieldFileUpload({
    envelopeId: envelope.id,
    fieldId: field.id,
    fileName,
    contentType,
    fileSize,
  });
};
