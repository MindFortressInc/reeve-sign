import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { AppErrorCode } from '@documenso/lib/errors/app-error';
import { deleteDocument } from '@documenso/lib/server-only/document/delete-document';
import { createAttachment } from '@documenso/lib/server-only/envelope-attachment/create-attachment';
import { deleteAttachment } from '@documenso/lib/server-only/envelope-attachment/delete-attachment';
import { findAttachmentsByEnvelopeId } from '@documenso/lib/server-only/envelope-attachment/find-attachments-by-envelope-id';
import { updateAttachment } from '@documenso/lib/server-only/envelope-attachment/update-attachment';
import { getApiTokenByToken } from '@documenso/lib/server-only/public-api/get-api-token-by-token';
import { getRecipientById } from '@documenso/lib/server-only/recipient/get-recipient-by-id';
import { toFileUploadCustomText } from '@documenso/lib/types/field-file-upload';
import { getFileServerSide } from '@documenso/lib/universal/upload/get-file.server';
import { getPresignGetUrl } from '@documenso/lib/universal/upload/server-actions';
import { getEnvelopeFieldFileDownloadUrlRoute } from '@documenso/trpc/server/envelope-router/envelope-fields/get-envelope-field-file-download-url';
import { getEnvelopeRecipientRoute } from '@documenso/trpc/server/envelope-router/envelope-recipients/get-envelope-recipient';
import { createCallerFactory, router } from '@documenso/trpc/server/trpc';
import {
  DocumentStatus,
  DocumentVisibility,
  EnvelopeType,
  FieldType,
  ReadStatus,
  RecipientRole,
  SendStatus,
  SigningStatus,
  TeamMemberRole,
  TemplateType,
} from '@prisma/client';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadRoute } from './api/download/download';
import { filesRoute } from './api/files/files';
import type { HonoEnv } from './router';

/**
 * DEV-22994: a team member may only act on envelopes they can see. In a
 * Reeve-provisioned organisation every document is `ADMIN` visible, so a MEMBER
 * must reach their own documents only, by any ID.
 *
 * The queries run against made-up rows held in memory. `matches` evaluates the
 * real Prisma `where` clauses, so a check that is missing from a query lets the
 * row through here as it would in the database.
 */

type Row = Record<string, unknown>;

const { prismaMock, tx } = vi.hoisted(() => {
  const isObject = (value: unknown): value is Row => typeof value === 'object' && value !== null;

  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, condition]) => {
      if (condition === undefined) {
        return true;
      }

      if (key === 'OR') {
        return (condition as Row[]).some((branch) => matches(row, branch));
      }

      const value = row[key];

      if (!isObject(condition)) {
        return value === condition;
      }

      if ('in' in condition) {
        return (condition.in as unknown[]).includes(value);
      }

      if ('some' in condition) {
        return ((value ?? []) as Row[]).some((item) => matches(item, condition.some as Row));
      }

      return isObject(value) && matches(value, condition);
    });

  // Applies the filters of an `include`, for example the caller's own team groups.
  const applyInclude = (row: Row, include: Row = {}) => {
    const filtered = Object.entries(include).flatMap(([key, value]) =>
      isObject(value) && isObject(value.where)
        ? [[key, (row[key] as Row[]).filter((item) => matches(item, value.where as Row))]]
        : [],
    );

    return { ...row, ...Object.fromEntries(filtered) };
  };

  const table = () => {
    const rows: Row[] = [];

    const find = vi.fn(({ where, include }: { where: Row; include?: Row }) => {
      const row = rows.find((candidate) => matches(candidate, where));

      return Promise.resolve(row ? applyInclude(row, include) : null);
    });

    return {
      rows,
      findFirst: find,
      findUnique: find,
      findMany: vi.fn(({ where }: { where: Row }) => Promise.resolve(rows.filter((row) => matches(row, where)))),
      create: vi.fn(({ data }: { data: Row }) => Promise.resolve(data)),
      update: vi.fn(({ data }: { data: Row }) => Promise.resolve(data)),
      delete: vi.fn(() => Promise.resolve({})),
    };
  };

  const tx = {
    documentAuditLog: { create: vi.fn() },
    envelope: { delete: vi.fn(), update: vi.fn() },
  };

  return {
    tx,
    prismaMock: {
      user: table(),
      team: table(),
      apiToken: table(),
      organisation: table(),
      envelope: table(),
      envelopeItem: table(),
      envelopeAttachment: table(),
      recipient: table(),
      field: table(),
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => await fn(tx)),
    },
  };
});

vi.mock('@documenso/prisma', () => ({ prisma: prismaMock }));

vi.mock('@documenso/lib/client-only/providers/i18n-server', () => ({
  loadCatalog: vi.fn((lang: string) => Promise.resolve({ [lang]: {} })),
  allI18nInstances: Promise.resolve({}),
  getI18nInstance: vi.fn(() => Promise.resolve({ _: (message: unknown) => message })),
}));
vi.mock('@documenso/auth/server/lib/utils/get-session', () => ({ getOptionalSession: vi.fn() }));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: vi.fn() } }));
vi.mock('@documenso/lib/server-only/email/get-email-context', () => ({ getEmailContext: vi.fn(async () => ({})) }));
vi.mock('@documenso/lib/server-only/public-api/get-api-token-by-token', () => ({ getApiTokenByToken: vi.fn() }));
vi.mock('@documenso/lib/server-only/webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('@documenso/lib/types/webhook-payload', () => ({
  mapEnvelopeToWebhookDocumentPayload: vi.fn(),
  ZWebhookDocumentSchema: { parse: vi.fn() },
}));
vi.mock('@documenso/lib/universal/upload/get-file.server', () => ({ getFileServerSide: vi.fn() }));
vi.mock('@documenso/lib/universal/upload/server-actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@documenso/lib/universal/upload/server-actions')>()),
  getPresignGetUrl: vi.fn(),
}));

const TEAM_ID = 7;
const SIBLING_TEAM_ID = 8;

// Sends every envelope below.
const ALICE = { id: 1, email: 'alice@example.com', name: 'Alice' };
const BOB = { id: 2, email: 'bob@example.com', name: 'Bob' };
const TEAM_ADMIN = { id: 3, email: 'admin@example.com', name: 'Team Admin' };
// A colleague of Alice, and a signer on her documents.
const CAROL = { id: 4, email: 'carol@example.com', name: 'Carol' };
const OUTSIDER = { id: 5, email: 'outsider@example.com', name: 'Outsider' };
const SIBLING_MEMBER = { id: 6, email: 'sibling-member@example.com', name: 'Sibling Member' };
const SIBLING_ADMIN = { id: 8, email: 'sibling-admin@example.com', name: 'Sibling Admin' };
// Owns the organisation, and the API token reeve-services calls with.
const SYSTEM_USER = { id: 900, email: 'reeve-system@example.com', name: 'Reeve System' };

type TestUser = typeof ALICE;

const teamGroup = (teamRole: TeamMemberRole, users: TestUser[]) => ({
  teamRole,
  organisationGroup: {
    organisationGroupMembers: users.map((user) => ({ organisationMember: { userId: user.id } })),
  },
});

const buildTeam = (id: number, teamGroups: Row[]) => ({
  id,
  url: `team-${id}`,
  organisationId: 'org_1',
  teamEmail: null,
  teamGlobalSettings: {},
  teamGroups,
});

const team = buildTeam(TEAM_ID, [
  teamGroup(TeamMemberRole.ADMIN, [TEAM_ADMIN, SYSTEM_USER]),
  teamGroup(TeamMemberRole.MEMBER, [ALICE, BOB, CAROL]),
]);
const siblingTeam = buildTeam(SIBLING_TEAM_ID, [
  teamGroup(TeamMemberRole.ADMIN, [SIBLING_ADMIN]),
  teamGroup(TeamMemberRole.MEMBER, [SIBLING_MEMBER]),
]);
const organisation = { id: 'org_1', organisationGlobalSettings: {}, teams: [team, siblingTeam] };

const uploadedFile = {
  key: 'field-uploads/envelope_test/1/abc/receipt.pdf',
  fileName: 'receipt.pdf',
  size: 1024,
  mimeType: 'application/pdf',
};

const buildEnvelope = (index: number, options: { visibility: DocumentVisibility } & Row) => {
  const type = options.type ?? EnvelopeType.DOCUMENT;

  const envelope = {
    id: `envelope_${index}`,
    secondaryId: type === EnvelopeType.DOCUMENT ? `document_${index}` : `template_${index}`,
    type,
    templateType: TemplateType.PRIVATE,
    status: DocumentStatus.PENDING,
    userId: ALICE.id,
    user: ALICE,
    teamId: TEAM_ID,
    team: { ...team, organisation },
    title: 'Offer letter',
    deletedAt: null,
    documentMeta: null,
    ...options,
  };

  const recipient = {
    id: index * 10,
    envelopeId: envelope.id,
    email: CAROL.email,
    name: CAROL.name,
    token: `signing-token-${index}`,
    role: RecipientRole.SIGNER,
    readStatus: ReadStatus.NOT_OPENED,
    signingStatus: SigningStatus.NOT_SIGNED,
    sendStatus: SendStatus.NOT_SENT,
    documentDeletedAt: null,
    expired: null,
    expiresAt: null,
    expirationNotifiedAt: null,
    signedAt: null,
    authOptions: null,
    signingOrder: null,
    rejectionReason: null,
    fields: [],
  };

  const envelopeItem = {
    id: `envelope_item_${index}`,
    envelopeId: envelope.id,
    title: 'Offer letter',
    documentDataId: `data_${index}`,
    documentData: { id: `data_${index}`, type: 'BYTES_64', data: 'c2lnbmVk', initialData: 'aW5pdGlhbA==' },
  };

  const row = { ...envelope, recipients: [recipient], envelopeItems: [envelopeItem] };

  prismaMock.envelope.rows.push(row);
  prismaMock.recipient.rows.push({ ...recipient, envelope: row });
  prismaMock.envelopeItem.rows.push({ ...envelopeItem, envelope: row });
  prismaMock.envelopeAttachment.rows.push({ id: `attachment_${index}`, envelopeId: envelope.id, envelope: row });
  prismaMock.field.rows.push({
    id: index * 100,
    envelopeId: envelope.id,
    type: FieldType.FILE_UPLOAD,
    inserted: true,
    customText: toFileUploadCustomText(uploadedFile),
    envelope: row,
  });

  return index;
};

prismaMock.user.rows.push(ALICE, BOB, TEAM_ADMIN, CAROL, OUTSIDER, SIBLING_MEMBER, SIBLING_ADMIN, SYSTEM_USER);
prismaMock.team.rows.push({ ...team, organisation }, { ...siblingTeam, organisation });

const PRIVATE_DOCUMENT = buildEnvelope(11, { visibility: DocumentVisibility.ADMIN });
const SHARED_DOCUMENT = buildEnvelope(12, { visibility: DocumentVisibility.EVERYONE });
const PRIVATE_TEMPLATE = buildEnvelope(13, { visibility: DocumentVisibility.ADMIN, type: EnvelopeType.TEMPLATE });
const PRIVATE_ORG_TEMPLATE = buildEnvelope(14, {
  visibility: DocumentVisibility.ADMIN,
  type: EnvelopeType.TEMPLATE,
  templateType: TemplateType.ORGANISATION,
});
const SHARED_ORG_TEMPLATE = buildEnvelope(15, {
  visibility: DocumentVisibility.EVERYONE,
  type: EnvelopeType.TEMPLATE,
  templateType: TemplateType.ORGANISATION,
});

const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };

const createCaller = createCallerFactory(
  router({ getRecipient: getEnvelopeRecipientRoute, getFieldFile: getEnvelopeFieldFileDownloadUrlRoute }),
);

const callAs = (user: TestUser) =>
  createCaller({
    logger,
    session: { id: 'session' },
    user,
    teamId: TEAM_ID,
    req: new Request('http://localhost/api/trpc'),
    res: new Response(),
    metadata: { requestMetadata: {}, source: 'app', auth: null },
  } as never);

const app = new Hono<HonoEnv>()
  .use('*', async (c, next) => {
    c.set('logger', logger as never);

    await next();
  })
  .route('/api/files', filesRoute)
  .route('/api/v2', downloadRoute);

const fetchFile = async (path: string, init?: RequestInit) => {
  const response = await app.request(`http://localhost${path}`, init);

  if (response.status !== 200) {
    throw { code: response.status };
  }

  return response.status;
};

const fetchFileAs = async (user: TestUser, path: string) => {
  vi.mocked(getOptionalSession).mockResolvedValue({ isAuthenticated: true, session: {}, user } as never);

  return await fetchFile(path);
};

const requestMetadata = { requestMetadata: {}, source: 'app', auth: 'session' } as const;

type Action = (user: TestUser, index: number) => Promise<unknown>;

const readActions: Array<[string, Action]> = [
  [
    'getRecipientById',
    async ({ id: userId }, index) =>
      await getRecipientById({
        recipientId: index * 10,
        userId,
        teamId: TEAM_ID,
        type: index === PRIVATE_TEMPLATE ? EnvelopeType.TEMPLATE : EnvelopeType.DOCUMENT,
      }),
  ],
  ['envelope.recipient.get', async (user, index) => await callAs(user).getRecipient({ recipientId: index * 10 })],
  [
    'envelope.field.getFileDownloadUrl',
    async (user, index) => await callAs(user).getFieldFile({ fieldId: index * 100 }),
  ],
  [
    'findAttachmentsByEnvelopeId',
    async ({ id: userId }, index) =>
      await findAttachmentsByEnvelopeId({ envelopeId: `envelope_${index}`, userId, teamId: TEAM_ID }),
  ],
  [
    'GET /api/files/envelope/:id/envelopeItem/:itemId',
    async (user, index) =>
      await fetchFileAs(user, `/api/files/envelope/envelope_${index}/envelopeItem/envelope_item_${index}`),
  ],
  [
    'GET /api/files/envelope/:id/envelopeItem/:itemId/download',
    async (user, index) =>
      await fetchFileAs(
        user,
        `/api/files/envelope/envelope_${index}/envelopeItem/envelope_item_${index}/download/original`,
      ),
  ],
  [
    'GET /api/files/envelope/:id/envelopeItem/:itemId/dataId/:dataId/:version/item.pdf',
    async (user, index) =>
      await fetchFileAs(
        user,
        `/api/files/envelope/envelope_${index}/envelopeItem/envelope_item_${index}/dataId/data_${index}/current/item.pdf`,
      ),
  ],
  [
    'GET /api/v2/envelope/item/:itemId/download',
    async (user, index) => {
      vi.mocked(getApiTokenByToken).mockResolvedValue({ id: 1, teamId: TEAM_ID, user } as never);

      return await fetchFile(`/api/v2/envelope/item/envelope_item_${index}/download`, {
        headers: { authorization: 'Bearer api_test' },
      });
    },
  ],
];

const attachmentWriteActions: Array<[string, Action]> = [
  [
    'createAttachment',
    async ({ id: userId }, index) =>
      await createAttachment({
        envelopeId: `envelope_${index}`,
        userId,
        teamId: TEAM_ID,
        data: { label: 'Link', data: 'https://example.com' },
      }),
  ],
  [
    'updateAttachment',
    async ({ id: userId }, index) =>
      await updateAttachment({ id: `attachment_${index}`, userId, teamId: TEAM_ID, data: { label: 'Renamed' } }),
  ],
  [
    'deleteAttachment',
    async ({ id: userId }, index) => await deleteAttachment({ id: `attachment_${index}`, userId, teamId: TEAM_ID }),
  ],
];

// The app error code, the HTTP status of a file route, or 'ALLOWED'.
const outcomeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;

    return 'ALLOWED';
  } catch (error) {
    const { code, cause } = error as { code?: string | number; cause?: { code?: string } };

    return cause?.code ?? code ?? error;
  }
};

const REFUSED = [AppErrorCode.NOT_FOUND, 403, 404];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('REEVE_SIGN_SYSTEM_USER_EMAIL', SYSTEM_USER.email);
  vi.mocked(getFileServerSide).mockResolvedValue(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
  vi.mocked(getPresignGetUrl).mockResolvedValue({ key: uploadedFile.key, url: 'https://s3.example.com/x' } as never);
});

describe.each([...readActions, ...attachmentWriteActions])('%s', (_name, action) => {
  it("refuses a member on a colleague's document they cannot see", async () => {
    expect(REFUSED).toContain(await outcomeOf(action(BOB, PRIVATE_DOCUMENT)));

    expect(getFileServerSide).not.toHaveBeenCalled();
    expect(getPresignGetUrl).not.toHaveBeenCalled();
    expect(prismaMock.envelopeAttachment.findMany).not.toHaveBeenCalled();
    expect(prismaMock.envelopeAttachment.create).not.toHaveBeenCalled();
    expect(prismaMock.envelopeAttachment.update).not.toHaveBeenCalled();
    expect(prismaMock.envelopeAttachment.delete).not.toHaveBeenCalled();
  });

  it("refuses a member on a colleague's template they cannot see", async () => {
    expect(REFUSED).toContain(await outcomeOf(action(BOB, PRIVATE_TEMPLATE)));
  });

  it('refuses a user outside the team, whatever the visibility', async () => {
    expect(REFUSED).toContain(await outcomeOf(action(OUTSIDER, SHARED_DOCUMENT)));
  });

  it.each([
    ['the owner', ALICE],
    ['a team admin', TEAM_ADMIN],
    ["the Reeve system user, with its own team's token", SYSTEM_USER],
  ])('still works for %s', async (_who, user) => {
    expect(await outcomeOf(action(user, PRIVATE_DOCUMENT))).toBe('ALLOWED');
    expect(await outcomeOf(action(user, PRIVATE_TEMPLATE))).toBe('ALLOWED');
  });

  it('still works for a member on a document everyone in the team can see', async () => {
    expect(await outcomeOf(action(BOB, SHARED_DOCUMENT))).toBe('ALLOWED');
  });
});

describe('deleteDocument', () => {
  const deleteAs = async (user: TestUser, index: number, teamId = TEAM_ID) =>
    await deleteDocument({ id: { type: 'documentId', id: index }, userId: user.id, teamId, requestMetadata });

  it("refuses a member on a colleague's document they cannot see", async () => {
    expect(await outcomeOf(deleteAs(BOB, PRIVATE_DOCUMENT))).toBe(AppErrorCode.UNAUTHORIZED);

    expect(tx.envelope.delete).not.toHaveBeenCalled();
    expect(prismaMock.recipient.update).not.toHaveBeenCalled();
  });

  it("only hides a colleague's document from a member who is a recipient of it", async () => {
    await deleteAs(CAROL, PRIVATE_DOCUMENT);

    expect(tx.envelope.delete).not.toHaveBeenCalled();
    expect(tx.envelope.update).not.toHaveBeenCalled();
    expect(prismaMock.recipient.update).toHaveBeenCalledWith({
      where: { id: PRIVATE_DOCUMENT * 10 },
      data: { documentDeletedAt: expect.any(String) },
    });
  });

  it.each([
    ['the owner', ALICE, PRIVATE_DOCUMENT],
    ['a team admin', TEAM_ADMIN, PRIVATE_DOCUMENT],
    ["the Reeve system user, with its own team's token", SYSTEM_USER, PRIVATE_DOCUMENT],
    ['a member, on a document everyone in the team can see', BOB, SHARED_DOCUMENT],
  ])('still deletes for %s', async (_who, user, index) => {
    await deleteAs(user, index);

    expect(tx.envelope.delete).toHaveBeenCalledWith({
      where: { id: `envelope_${index}`, status: { not: DocumentStatus.COMPLETED } },
    });
  });

  it("still refuses the Reeve system user with another team's token (DEV-20496)", async () => {
    expect(await outcomeOf(deleteAs(SYSTEM_USER, PRIVATE_DOCUMENT, SIBLING_TEAM_ID))).toBe(AppErrorCode.NOT_FOUND);

    expect(tx.envelope.delete).not.toHaveBeenCalled();
  });
});

describe('organisation template files', () => {
  const fetchTemplateAs = async (user: TestUser, index: number) =>
    await outcomeOf(fetchFileAs(user, `/api/files/envelope/envelope_${index}/envelopeItem/envelope_item_${index}`));

  it('serves a sibling team member a template their role can see', async () => {
    expect(await fetchTemplateAs(SIBLING_MEMBER, SHARED_ORG_TEMPLATE)).toBe('ALLOWED');
    expect(await fetchTemplateAs(SIBLING_ADMIN, PRIVATE_ORG_TEMPLATE)).toBe('ALLOWED');
  });

  it('refuses an organisation member a template their role cannot see', async () => {
    expect(await fetchTemplateAs(SIBLING_MEMBER, PRIVATE_ORG_TEMPLATE)).toBe(403);
    expect(await fetchTemplateAs(BOB, PRIVATE_ORG_TEMPLATE)).toBe(403);
  });

  it('refuses a user outside the organisation', async () => {
    expect(await fetchTemplateAs(OUTSIDER, SHARED_ORG_TEMPLATE)).toBe(403);
  });
});
