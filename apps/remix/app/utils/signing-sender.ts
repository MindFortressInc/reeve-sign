import { OrganisationType } from '@prisma/client';

type SigningPageSenderOptions = {
  user: { name: string | null; email: string };
  team: { name: string; teamEmail?: { email: string } | null } | null;
  organisationType: OrganisationType | undefined;
  includeSenderDetails: boolean;
};

/**
 * Who the v1 signing page header says invited the recipient, and whether it
 * continues `on behalf of "<team>"`.
 *
 * Mirrors the invite email: on-behalf-of only for ORGANISATION orgs with sender
 * details on (the setting defaults on for personal orgs too). With sender
 * details off, an ORGANISATION org names the team instead of the owner.
 */
export const getSigningPageSender = ({
  user,
  team,
  organisationType,
  includeSenderDetails,
}: SigningPageSenderOptions) => {
  const senderName = user.name ?? '';
  const isOrganisation = organisationType === OrganisationType.ORGANISATION;
  const onBehalfOf = includeSenderDetails && isOrganisation;
  const teamEmail = team?.teamEmail?.email ? `(${team.teamEmail.email})` : '';

  if (onBehalfOf) {
    return { senderName, senderEmail: teamEmail, onBehalfOf };
  }

  if (isOrganisation && team) {
    return { senderName: team.name, senderEmail: teamEmail, onBehalfOf };
  }

  return { senderName, senderEmail: `(${user.email})`, onBehalfOf };
};
