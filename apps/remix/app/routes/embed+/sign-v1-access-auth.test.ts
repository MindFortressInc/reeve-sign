import { DocumentStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-21702: the V1 signing embed checks the recipient's effective access auth
// (their own methods, else the document's), like the V2 embed and /sign. The
// turn check right after it is a sentinel: a refusal there proves access passed.

const { userMock, documentMock, recipientMock, hasPassMock } = vi.hoisted(() => ({
  userMock: vi.fn(),
  documentMock: vi.fn(),
  recipientMock: vi.fn(),
  hasPassMock: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: { recipient: { findFirst: vi.fn(async () => ({ envelope: { internalVersion: 1 } })) } },
}));
vi.mock('@documenso/auth/server/lib/utils/get-session', () => ({
  getOptionalSession: vi.fn(async () => ({ user: userMock() })),
}));
vi.mock('../../../server/utils/get-loader-session', () => ({
  getOptionalLoaderContext: () => ({ requestMetadata: {} }),
}));
vi.mock('@documenso/lib/server-only/document/get-document-by-token', () => ({
  getDocumentAndSenderByToken: vi.fn(async () => documentMock()),
}));
vi.mock('@documenso/lib/server-only/recipient/get-recipient-by-token', () => ({
  getRecipientByToken: vi.fn(async () => recipientMock()),
}));
vi.mock('@documenso/lib/server-only/field/get-fields-for-token', () => ({ getFieldsForToken: vi.fn(async () => []) }));
vi.mock('@documenso/lib/server-only/field/get-completed-fields-for-token', () => ({
  getCompletedFieldsForToken: vi.fn(async () => []),
}));
vi.mock('@documenso/lib/server-only/organisation/get-organisation-claims', () => ({
  getOrganisationClaimByTeamId: vi.fn(async () => ({ flags: { embedSigning: true } })),
}));
vi.mock('@documenso/lib/server-only/recipient/get-is-recipient-turn', () => ({
  getIsRecipientsTurnToSign: vi.fn(async () => false),
}));
vi.mock('@documenso/lib/server-only/recipient/text-code-pass', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasTextCodePass: hasPassMock,
}));
vi.mock('~/components/embed/embed-document-signing-page-v1', () => ({ EmbedSignDocumentV1ClientPage: () => null }));
vi.mock('~/components/embed/embed-document-signing-page-v2', () => ({ EmbedSignDocumentV2ClientPage: () => null }));

const { loader } = await import('./_v0+/sign.$token');

const SIGNER = { email: 'signer@example.com' };

type Case = { globalAccessAuth?: string[]; accessAuth?: string[]; user?: { email: string } | null; hasPass?: boolean };

/** What the loader refused with: the access check, or the later turn check (access passed). */
const refusalFor = async ({ globalAccessAuth = [], accessAuth = [], user = null, hasPass = false }: Case) => {
  userMock.mockReturnValue(user);
  hasPassMock.mockReturnValue(hasPass);
  documentMock.mockReturnValue({
    id: 1,
    teamId: 2,
    status: DocumentStatus.PENDING,
    completedAt: null,
    authOptions: { globalAccessAuth, globalActionAuth: [] },
  });
  recipientMock.mockReturnValue({ id: 7, email: SIGNER.email, authOptions: { accessAuth, actionAuth: [] } });

  try {
    await loader({
      request: new Request('http://localhost/embed/sign/tok'),
      params: { token: 'tok' },
    } as never);
  } catch (thrown) {
    return (thrown as { data: { type: string } }).data.type;
  }

  return null;
};

const REFUSED = 'embed-authentication-required';
const ACCESS_PASSED = 'embed-waiting-for-turn';

describe('V1 signing embed access auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('text code and account on the recipient: both are required', async () => {
    const accessAuth = ['SMS_CODE', 'ACCOUNT'];

    expect(await refusalFor({ accessAuth, hasPass: true })).toBe(REFUSED);
    expect(await refusalFor({ accessAuth, user: SIGNER })).toBe(REFUSED);
    expect(await refusalFor({ accessAuth, hasPass: true, user: { email: 'other@example.com' } })).toBe(REFUSED);
    expect(await refusalFor({ accessAuth, hasPass: true, user: SIGNER })).toBe(ACCESS_PASSED);
  });

  it('text code alone: needs the pass and no account', async () => {
    expect(await refusalFor({ accessAuth: ['SMS_CODE'] })).toBe(REFUSED);
    expect(await refusalFor({ accessAuth: ['SMS_CODE'], hasPass: true })).toBe(ACCESS_PASSED);
  });

  it("a recipient's own account requirement is enforced", async () => {
    expect(await refusalFor({ accessAuth: ['ACCOUNT'] })).toBe(REFUSED);
    expect(await refusalFor({ accessAuth: ['ACCOUNT'], user: SIGNER })).toBe(ACCESS_PASSED);
  });

  it("the document's access auth still applies when the recipient has none", async () => {
    expect(await refusalFor({ globalAccessAuth: ['ACCOUNT'] })).toBe(REFUSED);
    expect(await refusalFor({ globalAccessAuth: ['ACCOUNT'], user: SIGNER })).toBe(ACCESS_PASSED);
    expect(await refusalFor({})).toBe(ACCESS_PASSED);
  });
});
