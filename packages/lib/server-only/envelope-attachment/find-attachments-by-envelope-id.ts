import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { prisma } from '@documenso/prisma';

import { buildTeamWhereQuery } from '../../utils/teams';
import { getEnvelopeWhereInput } from '../envelope/get-envelope-by-id';

export type FindAttachmentsByEnvelopeIdOptions = {
  envelopeId: string;
  userId: number;
  teamId: number;
};

export const findAttachmentsByEnvelopeId = async ({
  envelopeId,
  userId,
  teamId,
}: FindAttachmentsByEnvelopeIdOptions) => {
  const { envelopeWhereInput } = await getEnvelopeWhereInput({
    id: {
      type: 'envelopeId',
      id: envelopeId,
    },
    type: null,
    userId,
    teamId,
  });

  const envelope = await prisma.envelope.findFirst({
    where: {
      ...envelopeWhereInput,
      team: buildTeamWhereQuery({ teamId, userId }),
    },
  });

  if (!envelope) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'Envelope not found',
    });
  }

  return await prisma.envelopeAttachment.findMany({
    where: {
      envelopeId,
    },
    orderBy: {
      createdAt: 'asc',
    },
  });
};
