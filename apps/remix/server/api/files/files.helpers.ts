import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { TEAM_DOCUMENT_VISIBILITY_MAP } from '@documenso/lib/constants/teams';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { isEnvelopeVisibleToUser } from '@documenso/lib/server-only/envelope/is-envelope-visible-to-user';
import { generatePartialSignedPdf } from '@documenso/lib/server-only/pdf/generate-partial-signed-pdf';
import { canViewCompletedLinkByToken } from '@documenso/lib/server-only/recipient/completed-link-access';
import { hasRecipientAccessByToken } from '@documenso/lib/server-only/recipient/recipient-access-by-token';
import { hasTextCodeAccessByToken } from '@documenso/lib/server-only/recipient/text-code-pass';
import { isReeveAdminSystemUserId } from '@documenso/lib/server-only/reeve-admin/get-reeve-admin-system-user';
import { sha256 } from '@documenso/lib/universal/crypto';
import { getFileServerSide } from '@documenso/lib/universal/upload/get-file.server';
import { buildTeamWhereQuery } from '@documenso/lib/utils/teams';
import { prisma } from '@documenso/prisma';
import {
  type DocumentDataType,
  DocumentStatus,
  type EnvelopeType,
  EnvelopeType as EnvelopeTypeEnum,
  type RecipientRole,
  type SigningStatus,
  TeamMemberRole,
  type TemplateType,
  TemplateType as TemplateTypeEnum,
} from '@prisma/client';
import contentDisposition from 'content-disposition';
import type { Context } from 'hono';
import { match } from 'ts-pattern';

import type { HonoEnv } from '../../router';

type DocumentDataInput = {
  type: DocumentDataType;
  data: string;
  initialData: string;
};

type EnvelopeForPendingDownload = {
  id: string;
  status: DocumentStatus;
  internalVersion: number;
  recipients: Array<{
    role: RecipientRole;
    signingStatus: SigningStatus;
  }>;
};

/**
 * Options shape varies by `version`:
 * - `signed` / `original`: serves stored bytes; only needs envelope `status` for cache headers.
 * - `pending`: generates a fresh PDF with currently-inserted fields burned in; needs the
 *   full envelope (id, status, internalVersion, recipients) plus envelopeItemId to query fields.
 */
type HandleEnvelopeItemFileRequestOptions = {
  title: string;
  documentData: DocumentDataInput;
  isDownload: boolean;
  context: Context<HonoEnv>;
} & (
  | {
      version: 'signed' | 'original';
      status: DocumentStatus;
    }
  | {
      version: 'pending';
      envelopeItemId: string;
      envelope: EnvelopeForPendingDownload;
    }
);

/**
 * Single entry point for envelope item file requests (view and download).
 *
 * Dispatches on `version`:
 * - `signed` / `original`: returns the stored PDF bytes as-is.
 * - `pending`: generates an on-demand PDF with all currently-inserted fields burned in.
 */
export const handleEnvelopeItemFileRequest = async (options: HandleEnvelopeItemFileRequestOptions) => {
  if (options.version === 'pending') {
    return handlePendingFileRequest(options);
  }

  return handleStaticFileRequest(options);
};

type StaticFileRequestOptions = Extract<HandleEnvelopeItemFileRequestOptions, { version: 'signed' | 'original' }>;

const handleStaticFileRequest = async ({
  title,
  status,
  documentData,
  version,
  isDownload,
  context: c,
}: StaticFileRequestOptions) => {
  const documentDataToUse = version === 'signed' ? documentData.data : documentData.initialData;

  const etag = Buffer.from(sha256(documentDataToUse)).toString('hex');

  if (c.req.header('If-None-Match') === etag && !isDownload) {
    return c.body(null, 304);
  }

  const file = await getFileServerSide({
    type: documentData.type,
    data: documentDataToUse,
  }).catch((error) => {
    console.error(error);

    return null;
  });

  if (!file) {
    return c.json({ error: 'File not found' }, 404);
  }

  c.header('Content-Type', 'application/pdf');
  c.header('ETag', etag);

  if (!isDownload) {
    if (status === DocumentStatus.COMPLETED) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      c.header('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  }

  if (isDownload) {
    // Generate filename following the pattern from envelope-download-dialog.tsx
    const baseTitle = title.replace(/\.pdf$/, '');
    const suffix = version === 'signed' ? '_signed.pdf' : '.pdf';
    const filename = `${baseTitle}${suffix}`;

    c.header('Content-Disposition', contentDisposition(filename));

    // For downloads, prevent caching to ensure fresh data
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    c.header('Pragma', 'no-cache');
    c.header('Expires', '0');
  }

  return c.body(file);
};

type PendingFileRequestOptions = Extract<HandleEnvelopeItemFileRequestOptions, { version: 'pending' }>;

const handlePendingFileRequest = async ({
  title,
  envelopeItemId,
  envelope,
  documentData,
  context: c,
}: PendingFileRequestOptions) => {
  if (envelope.status !== DocumentStatus.PENDING) {
    const errorCode = match(envelope.status)
      .with(DocumentStatus.DRAFT, () => AppErrorCode.ENVELOPE_DRAFT)
      .with(DocumentStatus.COMPLETED, () => AppErrorCode.ENVELOPE_COMPLETED)
      .with(DocumentStatus.REJECTED, () => AppErrorCode.ENVELOPE_REJECTED)
      .otherwise(() => AppErrorCode.INVALID_REQUEST);

    throw new AppError(errorCode, {
      message: `Envelope ${envelope.id} must be pending to download a partially signed PDF`,
      statusCode: 400,
    });
  }

  if (envelope.internalVersion !== 2) {
    throw new AppError(AppErrorCode.ENVELOPE_LEGACY, {
      message: `Envelope ${envelope.id} is a legacy envelope and does not support partially signed PDF downloads`,
      statusCode: 400,
    });
  }

  const fields = await prisma.field.findMany({
    where: {
      envelopeItemId,
      inserted: true,
    },
    include: {
      signature: true,
    },
    orderBy: {
      id: 'asc',
    },
  });

  const etag = Buffer.from(
    sha256(
      JSON.stringify({
        envelopeStatus: envelope.status,
        fields: fields.map((field) => ({
          id: field.id,
          customText: field.customText,
          signatureId: field.signature?.id ?? null,
          signatureCreated: field.signature?.created ?? null,
        })),
      }),
    ),
  ).toString('hex');

  if (c.req.header('If-None-Match') === etag) {
    c.header('ETag', etag);
    c.header('Cache-Control', 'no-store, private');

    return c.body(null, 304);
  }

  const file = await getFileServerSide({
    type: documentData.type,
    data: documentData.initialData,
  }).catch((error) => {
    console.error(error);

    return null;
  });

  if (!file) {
    return c.json({ error: 'File not found' }, 404);
  }

  const pdf = await generatePartialSignedPdf({
    pdfData: file,
    fields,
  });

  c.get('logger').info({
    source: 'pendingPdfDownload',
    envelopeId: envelope.id,
    envelopeItemId,
    insertedFieldCount: fields.length,
    etag,
  });

  c.header('Content-Type', 'application/pdf');
  c.header('Cache-Control', 'no-store, private');
  c.header('ETag', etag);

  const baseTitle = title.replace(/\.pdf$/i, '');
  const filename = `${baseTitle}_pending.pdf`;

  c.header('Content-Disposition', contentDisposition(filename));

  return c.body(pdf);
};

type CheckTokenFileAccessOptions = {
  token: string;
  context: Context<HonoEnv>;
};

/**
 * Check whether this request may read the files a signing token points to.
 * QR certificate tokens are unaffected.
 */
export const checkTokenFileAccess = async ({ token, context }: CheckTokenFileAccessOptions): Promise<boolean> => {
  if (token.startsWith('qr_')) {
    return true;
  }

  const { user } = await getOptionalSession(context);

  // DEV-15772: same 7-day rule as /sign/<token>/complete.
  if (!(await canViewCompletedLinkByToken({ token, sessionUser: user }))) {
    return false;
  }

  // DEV-21702: a text-code signer's bytes need the pass from the code step.
  if (!(await hasTextCodeAccessByToken({ token }))) {
    return false;
  }

  // DEV-23388: a recipient who needs an account needs it for the bytes too.
  return await hasRecipientAccessByToken({ token, userId: user?.id });
};

type CheckEnvelopeFileAccessOptions = {
  envelopeId: string;
  userId: number;
  teamId: number;
  envelopeType: EnvelopeType;
  templateType: TemplateType;

  /**
   * The team of the presign token that authenticated the caller, when one did.
   */
  presignTokenTeamId?: number;
};

/**
 * Check whether a user has access to an envelope's file.
 *
 * First checks that the user can see the envelope through its team (DEV-22994).
 * If that fails and the envelope is an ORGANISATION template (not a document),
 * falls back to checking whether the user's role in any team of the same
 * organisation meets its visibility, as `getOrganisationTemplateById` does.
 */
export const checkEnvelopeFileAccess = async ({
  envelopeId,
  userId,
  teamId,
  envelopeType,
  templateType,
  presignTokenTeamId,
}: CheckEnvelopeFileAccessOptions): Promise<boolean> => {
  // DEV-20496: the Reeve system user belongs to every Reeve-provisioned team,
  // so its presign tokens only reach envelopes in the token's own team.
  if (presignTokenTeamId !== undefined && presignTokenTeamId !== teamId && (await isReeveAdminSystemUserId(userId))) {
    return false;
  }

  // Throws when the user is not in the envelope's team.
  const isEnvelopeVisible = await isEnvelopeVisibleToUser({ envelopeId, userId, teamId }).catch(() => false);

  if (isEnvelopeVisible) {
    return true;
  }

  if (envelopeType === EnvelopeTypeEnum.TEMPLATE && templateType === TemplateTypeEnum.ORGANISATION) {
    const organisationTemplate = await prisma.envelope.findFirst({
      where: {
        id: envelopeId,
        OR: Object.values(TeamMemberRole).map((role) => ({
          visibility: {
            in: TEAM_DOCUMENT_VISIBILITY_MAP[role],
          },
          team: {
            organisation: {
              teams: {
                some: buildTeamWhereQuery({ teamId: undefined, userId, roles: [role] }),
              },
            },
          },
        })),
      },
      select: { id: true },
    });

    return organisationTemplate !== null;
  }

  return false;
};
