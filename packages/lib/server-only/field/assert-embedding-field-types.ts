import { prisma } from '@documenso/prisma';
import { type EnvelopeType, FieldType, RecipientRole } from '@prisma/client';

import { AppError, AppErrorCode } from '../../errors/app-error';
import type { EnvelopeIdOptions } from '../../utils/envelope';
import { assertFieldTypeSupportedByEnvelope } from '../../utils/fields';
import { getEnvelopeWhereInput } from '../envelope/get-envelope-by-id';

type AssertEmbeddingFieldTypesOptions = {
  id: EnvelopeIdOptions;
  type?: EnvelopeType | null;
  userId: number;
  teamId: number;
  recipients: {
    id?: number;
    role: RecipientRole;
    fields?: { id?: number; type: FieldType; envelopeItemId: string }[];
  }[];
  removedOrReplacedItemIds?: string[];
};

/** Reject unsupported fields before an embedding save edits items, metadata, or recipients. */
export const assertEmbeddingFieldTypes = async ({
  id,
  type = null,
  userId,
  teamId,
  recipients,
  removedOrReplacedItemIds = [],
}: AssertEmbeddingFieldTypesOptions) => {
  const uploads = recipients
    .flatMap((recipient) => recipient.fields ?? [])
    .filter((field) => field.type === FieldType.FILE_UPLOAD);

  if (uploads.length === 0) {
    return;
  }

  const { envelopeWhereInput } = await getEnvelopeWhereInput({ id, type, userId, teamId });
  const envelope = await prisma.envelope.findFirst({
    where: envelopeWhereInput,
    select: {
      internalVersion: true,
      fields: {
        where: { type: FieldType.FILE_UPLOAD },
        select: { id: true, envelopeItemId: true, recipient: { select: { id: true, role: true } } },
      },
    },
  });

  if (!envelope) {
    throw new AppError(AppErrorCode.NOT_FOUND, { message: 'Envelope not found' });
  }

  if (envelope.internalVersion === 2) {
    return;
  }

  for (const field of uploads) {
    const existing = envelope.fields.find((candidate) => candidate.id === field.id);
    const originalRecipient = existing?.recipient;
    const recipient = recipients.find((candidate) => candidate.id === originalRecipient?.id);

    // Changing to a fieldless role or removing the recipient can delete the row before the field save.
    const retainsRecipient =
      originalRecipient &&
      recipient &&
      (recipient.role === originalRecipient.role ||
        (recipient.role !== RecipientRole.CC && recipient.role !== RecipientRole.VIEWER));

    if (
      existing?.envelopeItemId !== field.envelopeItemId ||
      removedOrReplacedItemIds.includes(field.envelopeItemId) ||
      !retainsRecipient
    ) {
      assertFieldTypeSupportedByEnvelope(field.type, envelope.internalVersion);
    }
  }
};
