import { prisma } from '@documenso/prisma';

import { getEnvelopeWhereInput } from './get-envelope-by-id';

export type IsEnvelopeVisibleToUserOptions = {
  envelopeId: string;

  /**
   * The user ID who has been authenticated.
   */
  userId: number;

  /**
   * The unknown teamId from the request.
   */
  teamId: number;
};

/**
 * Whether the user may see the envelope: they own it, or their role in the team
 * meets its visibility (DEV-22994).
 *
 * Use it after looking up something by its own ID (a recipient, a field, an
 * attachment, an envelope item). `buildTeamWhereQuery` alone only proves team
 * membership, and says nothing about whether the member can see the envelope.
 *
 * Throws, like `getEnvelopeWhereInput`, when the user is not in the team.
 */
export const isEnvelopeVisibleToUser = async ({ envelopeId, userId, teamId }: IsEnvelopeVisibleToUserOptions) => {
  const { envelopeWhereInput } = await getEnvelopeWhereInput({
    id: {
      type: 'envelopeId',
      id: envelopeId,
    },
    type: null,
    userId,
    teamId,
  });

  const envelope = await prisma.envelope.findUnique({
    where: envelopeWhereInput,
    select: { id: true },
  });

  return envelope !== null;
};
