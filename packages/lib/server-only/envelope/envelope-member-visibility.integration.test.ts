/**
 * Real-Postgres integration test for DEV-22994: a team member may only act on
 * envelopes they can see, whatever ID they come in by.
 *
 * It checks the by-id rule (`isEnvelopeVisibleToUser`) against the list rule
 * (`findEnvelopes`) for every role and visibility, then drives the functions
 * that used to check team membership alone.
 *
 * Mock boundary (explicit): `triggerWebhook` and the mailer (external egress),
 * the email renderer, and the i18n catalog loader (compiled catalogs are a build
 * artefact). Everything else is real.
 *
 * Opt-in only, via RUN_DB_INTEGRATION_TESTS=true — see
 * conditional-visibility-consent.integration.test.ts's doc comment for the
 * full rationale.
 *
 *   RUN_DB_INTEGRATION_TESTS=true npx dotenv -e ../../.env -- \
 *     npx vitest run --config vitest.db-integration.config.ts
 */
import { prisma } from '@documenso/prisma';
import { seedPendingDocument } from '@documenso/prisma/seed/documents';
import { seedOrganisationMembers } from '@documenso/prisma/seed/organisations';
import { seedTeamMember } from '@documenso/prisma/seed/teams';
import { seedUser } from '@documenso/prisma/seed/users';
import { findInbox } from '@documenso/trpc/server/document-router/find-inbox';
import { setupI18n } from '@lingui/core';
import type { Team, User } from '@prisma/client';
import { DocumentVisibility, EnvelopeType, OrganisationMemberRole, TeamMemberRole } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { TEAM_DOCUMENT_VISIBILITY_MAP } from '../../constants/teams';
import { AppErrorCode } from '../../errors/app-error';
import { deleteDocument } from '../document/delete-document';
import { findDocuments } from '../document/find-documents';
import { createAttachment } from '../envelope-attachment/create-attachment';
import { deleteAttachment } from '../envelope-attachment/delete-attachment';
import { findAttachmentsByEnvelopeId } from '../envelope-attachment/find-attachments-by-envelope-id';
import { updateAttachment } from '../envelope-attachment/update-attachment';
import { getRecipientById } from '../recipient/get-recipient-by-id';
import { getTeamById } from '../team/get-team';
import { findEnvelopes } from './find-envelopes';
import { isEnvelopeVisibleToUser } from './is-envelope-visible-to-user';

const RUN_INTEGRATION = process.env.RUN_DB_INTEGRATION_TESTS === 'true';

vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: vi.fn() } }));
vi.mock('../../utils/render-email-with-i18n', () => ({ renderEmailWithI18N: vi.fn(() => Promise.resolve('')) }));
vi.mock('../../client-only/providers/i18n-server', () => ({
  getI18nInstance: () => {
    const i18n = setupI18n({ locale: 'en', messages: { en: {} } });
    i18n.activate('en');

    return Promise.resolve(i18n);
  },
}));

const ENV_KEY = 'REEVE_SIGN_SYSTEM_USER_EMAIL';
const SIGNER_EMAIL = 'signer@example.com';

const requestMetadata = { requestMetadata: {}, source: 'app', auth: 'session' } as const;

let team: Team;
// Owns the organisation, like the user behind a Reeve-provisioned one.
let systemUser: User;
let outsider: User;
// Sends every document below. A MEMBER, as is `coSigner`.
let sender: User;
let coSigner: User;

const userByRole = new Map<TeamMemberRole, User>();

const memberWithRole = (role: TeamMemberRole) => {
  const user = userByRole.get(role);

  if (!user) {
    throw new Error(`No seeded user for ${role}`);
  }

  return user;
};

const seedDocument = async (visibility: DocumentVisibility) => {
  const envelope = await seedPendingDocument(sender, team.id, [coSigner, SIGNER_EMAIL], {
    createDocumentOptions: { visibility },
  });

  const attachment = await prisma.envelopeAttachment.create({
    data: { envelopeId: envelope.id, type: 'link', label: 'Link', data: 'https://example.com' },
  });

  const signer = envelope.recipients.find((recipient) => recipient.email === SIGNER_EMAIL);

  if (!signer) {
    throw new Error('Signer was not seeded');
  }

  return { envelope, attachment, signer };
};

type SeededDocument = Awaited<ReturnType<typeof seedDocument>>;

const actions: Array<[string, (user: User, document: SeededDocument) => Promise<unknown>]> = [
  [
    'getRecipientById',
    async ({ id: userId }, { signer }) =>
      await getRecipientById({ recipientId: signer.id, userId, teamId: team.id, type: EnvelopeType.DOCUMENT }),
  ],
  [
    'findAttachmentsByEnvelopeId',
    async ({ id: userId }, { envelope }) =>
      await findAttachmentsByEnvelopeId({ envelopeId: envelope.id, userId, teamId: team.id }),
  ],
  [
    'createAttachment',
    async ({ id: userId }, { envelope }) =>
      await createAttachment({
        envelopeId: envelope.id,
        userId,
        teamId: team.id,
        data: { label: 'New', data: 'https://example.com/new' },
      }),
  ],
  [
    'updateAttachment',
    async ({ id: userId }, { attachment }) =>
      await updateAttachment({ id: attachment.id, userId, teamId: team.id, data: { label: 'Renamed' } }),
  ],
  [
    'deleteAttachment',
    async ({ id: userId }, { attachment }) => await deleteAttachment({ id: attachment.id, userId, teamId: team.id }),
  ],
  [
    'deleteDocument',
    async ({ id: userId }, { envelope }) =>
      await deleteDocument({ id: { type: 'envelopeId', id: envelope.id }, userId, teamId: team.id, requestMetadata }),
  ],
];

describe('a team member only reaches envelopes they can see (real Postgres)', () => {
  const originalValue = process.env[ENV_KEY];

  beforeAll(async () => {
    // Fail loudly, not a silent skip, when the dedicated config runs without
    // the flag (same gate as get-handoff-eligibility.integration.test.ts).
    if (!RUN_INTEGRATION) {
      throw new Error(
        'RUN_DB_INTEGRATION_TESTS=true environment variable must be set to run database integration tests',
      );
    }

    const seeded = await seedUser({ name: 'Reeve System' });

    systemUser = seeded.user;
    team = seeded.team;
    outsider = (await seedUser({ name: 'Outsider' })).user;

    for (const role of Object.values(TeamMemberRole)) {
      userByRole.set(role, await seedTeamMember({ teamId: team.id, role }));
    }

    const [seededSender, seededCoSigner] = await seedOrganisationMembers({
      members: [
        { organisationRole: OrganisationMemberRole.MEMBER },
        { organisationRole: OrganisationMemberRole.MEMBER },
      ],
      organisationId: seeded.organisation.id,
    });

    sender = seededSender;
    coSigner = seededCoSigner;

    process.env[ENV_KEY] = systemUser.email;
  });

  afterAll(async () => {
    if (originalValue === undefined) {
      delete process.env[ENV_KEY];
    } else {
      process.env[ENV_KEY] = originalValue;
    }

    await prisma.$disconnect();
  });

  it.each(
    Object.values(TeamMemberRole).flatMap((role) =>
      Object.values(DocumentVisibility).map((visibility) => [role, visibility] as const),
    ),
  )('%s on a %s document: by id and in the list agree', async (role, visibility) => {
    const user = memberWithRole(role);
    const { envelope } = await seedDocument(visibility);

    const { currentTeamRole } = await getTeamById({ userId: user.id, teamId: team.id });
    const isVisible = await isEnvelopeVisibleToUser({ envelopeId: envelope.id, userId: user.id, teamId: team.id });
    const list = await findEnvelopes({ userId: user.id, teamId: team.id, perPage: 100 });

    expect(currentTeamRole).toBe(role);
    expect(isVisible).toBe(TEAM_DOCUMENT_VISIBILITY_MAP[role].some((allowed) => allowed === visibility));
    expect(list.data.some(({ id }) => id === envelope.id)).toBe(isVisible);
  });

  it.each(actions)('%s refuses a member on a document they cannot see, and changes nothing', async (_name, action) => {
    const document = await seedDocument(DocumentVisibility.ADMIN);

    await expect(action(memberWithRole(TeamMemberRole.MEMBER), document)).rejects.toMatchObject({
      code: expect.stringMatching(`${AppErrorCode.NOT_FOUND}|${AppErrorCode.UNAUTHORIZED}`),
    });

    const row = await prisma.envelope.findUniqueOrThrow({
      where: { id: document.envelope.id },
      include: { envelopeAttachments: true },
    });

    expect(row.deletedAt).toBeNull();
    expect(row.envelopeAttachments).toEqual([document.attachment]);
  });

  it.each(actions)('%s refuses a user outside the team', async (_name, action) => {
    const document = await seedDocument(DocumentVisibility.EVERYONE);

    await expect(action(outsider, document)).rejects.toThrow();
  });

  // An action that refuses throws, which fails the test.
  it.each(actions)('%s still works for everyone who can see the document', async (_name, action) => {
    for (const user of [sender, memberWithRole(TeamMemberRole.ADMIN), systemUser]) {
      await action(user, await seedDocument(DocumentVisibility.ADMIN));
    }

    await action(memberWithRole(TeamMemberRole.MANAGER), await seedDocument(DocumentVisibility.MANAGER_AND_ABOVE));
    await action(memberWithRole(TeamMemberRole.MEMBER), await seedDocument(DocumentVisibility.EVERYONE));
  });

  it('deleteDocument only hides the document for a member who is a recipient of it', async () => {
    const { envelope } = await seedDocument(DocumentVisibility.ADMIN);

    await deleteDocument({
      id: { type: 'envelopeId', id: envelope.id },
      userId: coSigner.id,
      teamId: team.id,
      requestMetadata,
    });

    const row = await prisma.envelope.findUniqueOrThrow({
      where: { id: envelope.id },
      include: { recipients: true },
    });

    expect(row.deletedAt).toBeNull();
    expect(row.recipients.filter(({ documentDeletedAt }) => documentDeletedAt).map(({ email }) => email)).toEqual([
      coSigner.email,
    ]);
  });

  describe('signing tokens in lists', () => {
    const tokensOf = (list: { data: Array<{ id: string; recipients: Array<{ email: string; token: string }> }> }) =>
      new Map(
        list.data.map(({ id, recipients }) => [id, new Map(recipients.map(({ email, token }) => [email, token]))]),
      );

    it.each([
      ['findDocuments', async (user: User) => await findDocuments({ userId: user.id, teamId: team.id, perPage: 100 })],
      ['findInbox', async (user: User) => await findInbox({ userId: user.id, perPage: 100 })],
    ])('%s gives a recipient who cannot see the document their own token only', async (_name, find) => {
      const { envelope } = await seedDocument(DocumentVisibility.ADMIN);

      const tokens = tokensOf(await find(coSigner)).get(envelope.id);

      expect(tokens?.get(coSigner.email)).toMatch(/.+/);
      expect(tokens?.get(SIGNER_EMAIL)).toBe('');
    });

    it('findDocuments still gives every token to those who can see the document', async () => {
      const { envelope, signer } = await seedDocument(DocumentVisibility.ADMIN);

      for (const user of [sender, memberWithRole(TeamMemberRole.ADMIN), systemUser]) {
        const list = await findDocuments({ userId: user.id, teamId: team.id, perPage: 100 });

        expect(tokensOf(list).get(envelope.id)?.get(SIGNER_EMAIL)).toBe(signer.token);
      }
    });
  });
});
