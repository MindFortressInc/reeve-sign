import { findDocuments } from '@documenso/lib/server-only/document/find-documents';
import { searchDocumentsWithKeyword } from '@documenso/lib/server-only/document/search-documents-with-keyword';
import { isReeveAdminSystemUserEmail } from '@documenso/lib/server-only/reeve-admin/get-reeve-admin-system-user';
import { getTeamById } from '@documenso/lib/server-only/team/get-team';
import { maskRecipientTokensForDocument } from '@documenso/lib/utils/mask-recipient-tokens-for-document';
import { prisma } from '@documenso/prisma';
import type { EnvelopeWithRecipients } from '@documenso/prisma/types/document-with-recipient';
import { findInbox } from '@documenso/trpc/server/document-router/find-inbox';
import { DocumentVisibility, TeamMemberRole } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * DEV-22994: the document list and the inbox also show documents a user only
 * sees as a recipient. A signing token signs as its recipient, so those rows
 * must never carry a co-recipient's.
 */

vi.mock('@documenso/prisma', () => {
  // Stands in for the list query, which picks the row IDs. Any chained call returns itself.
  const query: unknown = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'execute') {
          return () => Promise.resolve([{ id: 'envelope_test' }]);
        }

        if (key === 'executeTakeFirstOrThrow') {
          return () => Promise.resolve({ total: 1 });
        }

        return () => query;
      },
    },
  );

  return {
    prisma: {
      user: { findFirstOrThrow: vi.fn() },
      envelope: { findMany: vi.fn(), count: vi.fn(() => Promise.resolve(1)) },
    },
    kyselyPrisma: { $kysely: query },
    sql: { lit: vi.fn() },
  };
});

vi.mock('@documenso/lib/server-only/team/get-team', () => ({ getTeamById: vi.fn() }));

vi.mock('@documenso/lib/server-only/team/get-user-team-groups', () => ({
  getUserTeamGroups: vi.fn(() => Promise.resolve(new Map())),
}));

vi.mock('@documenso/lib/server-only/reeve-admin/get-reeve-admin-system-user', () => ({
  isReeveAdminSystemUserEmail: vi.fn(),
}));

const TEAM_ID = 7;

const SENDER = { id: 1, email: 'sender@example.com', name: 'Sender' };
const CO_SIGNER = { id: 2, email: 'co-signer@example.com', name: 'Co-signer' };
const COLLEAGUE = { id: 3, email: 'colleague@example.com', name: 'Colleague' };

const TEAM_EMAIL = 'team@example.com';

const envelopeWith = (visibility: DocumentVisibility, teamId = TEAM_ID) => ({
  id: 'envelope_test',
  userId: SENDER.id,
  user: SENDER,
  teamId,
  visibility,
  recipients: [CO_SIGNER.email, 'signer@example.com', TEAM_EMAIL].map((email) => ({ email, token: `token:${email}` })),
});

type Scenario = { user: typeof SENDER; role: TeamMemberRole; envelope: ReturnType<typeof envelopeWith> };

const arrange = ({ user, role, envelope }: Scenario) => {
  vi.mocked(prisma.user.findFirstOrThrow).mockResolvedValue(user as never);
  vi.mocked(prisma.envelope.findMany).mockResolvedValue([envelope] as never);
  vi.mocked(getTeamById).mockResolvedValue({
    id: TEAM_ID,
    currentTeamRole: role,
    teamEmail: { email: TEAM_EMAIL },
  } as never);
};

const tokensIn = ({ data }: { data: Array<{ recipients: Array<{ token: string }> }> }) =>
  data.flatMap(({ recipients }) => recipients.map(({ token }) => token));

/**
 * Searches as a user who owns nothing and is in no team, for a document sent to their own email.
 * Only the filter on that email can find it, so the stand-in for the database checks just that one.
 */
const searchAs = async (email: string) => {
  const envelope = {
    ...envelopeWith(DocumentVisibility.EVERYONE),
    secondaryId: 'document_1',
    title: 'Offer letter',
    team: { url: 'team' },
    recipients: [{ email, token: `token:${email}` }],
  };

  type SearchArgs = { where: { OR: Array<{ recipients?: { some: { email: string } } }> } };

  vi.mocked(prisma.user.findFirstOrThrow).mockResolvedValue({ ...COLLEAGUE, email } as never);
  vi.mocked(prisma.envelope.findMany).mockImplementation((({ where }: SearchArgs) =>
    Promise.resolve(where.OR.some(({ recipients }) => recipients?.some.email === email) ? [envelope] : [])) as never);

  return await searchDocumentsWithKeyword({ query: 'offer', userId: COLLEAGUE.id });
};

const ALL_TOKENS = [`token:${CO_SIGNER.email}`, 'token:signer@example.com', `token:${TEAM_EMAIL}`];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('findDocuments', () => {
  const listAs = async (scenario: Scenario) => {
    arrange(scenario);

    return tokensIn(await findDocuments({ userId: scenario.user.id, teamId: TEAM_ID }));
  };

  it('gives a member who only sees the document as a recipient their own and the team email token', async () => {
    const envelope = envelopeWith(DocumentVisibility.ADMIN);

    expect(await listAs({ user: CO_SIGNER, role: TeamMemberRole.MEMBER, envelope })).toEqual([
      `token:${CO_SIGNER.email}`,
      '',
      `token:${TEAM_EMAIL}`,
    ]);
  });

  it("gives only the team email token on another team's document sent to the team email", async () => {
    const envelope = envelopeWith(DocumentVisibility.EVERYONE, TEAM_ID + 1);

    expect(await listAs({ user: COLLEAGUE, role: TeamMemberRole.ADMIN, envelope })).toEqual([
      '',
      '',
      `token:${TEAM_EMAIL}`,
    ]);
  });

  it.each([
    ['gives every token on a document the team email sent from another team', false, ALL_TOKENS],
    [
      "gives no co-recipient's token when that team email is the Reeve system user's",
      true,
      ['', '', `token:${TEAM_EMAIL}`],
    ],
  ])('%s', async (_what, isSystemUser, tokens) => {
    vi.mocked(isReeveAdminSystemUserEmail).mockResolvedValue(isSystemUser);

    const envelope = {
      ...envelopeWith(DocumentVisibility.ADMIN, TEAM_ID + 1),
      user: { ...SENDER, email: TEAM_EMAIL },
    };

    expect(await listAs({ user: COLLEAGUE, role: TeamMemberRole.MEMBER, envelope })).toEqual(tokens);
  });

  it.each([
    ['the owner', SENDER, TeamMemberRole.MEMBER, DocumentVisibility.ADMIN],
    ['a team admin', COLLEAGUE, TeamMemberRole.ADMIN, DocumentVisibility.ADMIN],
    ['a member, on a document everyone can see', COLLEAGUE, TeamMemberRole.MEMBER, DocumentVisibility.EVERYONE],
  ])('still gives every token to %s', async (_who, user, role, visibility) => {
    expect(await listAs({ user, role, envelope: envelopeWith(visibility) })).toEqual(ALL_TOKENS);
  });
});

describe('findInbox', () => {
  const inboxOf = async (user: typeof SENDER) => {
    arrange({ user, role: TeamMemberRole.MEMBER, envelope: envelopeWith(DocumentVisibility.ADMIN) });

    return tokensIn(await findInbox({ userId: user.id }));
  };

  it("gives a recipient their own token, never a co-recipient's", async () => {
    expect(await inboxOf(CO_SIGNER)).toEqual([`token:${CO_SIGNER.email}`, '', '']);
  });

  it('still gives the owner every token', async () => {
    expect(await inboxOf(SENDER)).toEqual(ALL_TOKENS);
  });
});

describe('searchDocumentsWithKeyword', () => {
  it('links a recipient to their own signing page', async () => {
    expect(await searchAs(CO_SIGNER.email)).toMatchObject([{ path: `/sign/token:${CO_SIGNER.email}` }]);
  });
});

/** DEV-23504: a signer may have no email, and an account with a blank one is not that signer. */
describe.each(['', ' '])('an account with the same blank email as the signer ("%s")', (email) => {
  const user = { ...COLLEAGUE, email };
  const envelope = { ...envelopeWith(DocumentVisibility.ADMIN), recipients: [{ email, token: 'token:no-email' }] };

  it('finds no document in the inbox', async () => {
    arrange({ user, role: TeamMemberRole.MEMBER, envelope });

    expect(await findInbox({ userId: user.id })).toMatchObject({ data: [], count: 0 });
  });

  it('finds no document in search', async () => {
    expect(await searchAs(email)).toEqual([]);
  });

  it("does not get the signer's token in the document list", async () => {
    arrange({ user, role: TeamMemberRole.MEMBER, envelope });

    expect(tokensIn(await findDocuments({ userId: user.id, teamId: TEAM_ID }))).toEqual(['']);
  });

  it("does not get the signer's token in a masked document", () => {
    const { Recipient } = maskRecipientTokensForDocument<EnvelopeWithRecipients>({ document: envelope as never, user });

    expect(Recipient).toMatchObject([{ token: '' }]);
  });
});
