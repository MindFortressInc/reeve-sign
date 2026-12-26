import { DocumentStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-15840: the multisign embed follows the 7-day rule of /sign/<token>/complete.
// Its loader data carries the qrToken and item ids that download the signed PDF.

const { userMock, documentMock } = vi.hoisted(() => ({ userMock: vi.fn(), documentMock: vi.fn() }));

vi.mock('@documenso/prisma', () => ({ prisma: {} }));
vi.mock('@documenso/auth/server/lib/utils/get-session', () => ({
  getOptionalSession: vi.fn(async () => ({ user: userMock() })),
}));
vi.mock('@documenso/lib/server-only/document/get-document-by-token', () => ({
  getDocumentAndSenderByToken: vi.fn(async ({ token }: { token: string }) => documentMock(token)),
}));
vi.mock('@documenso/lib/server-only/recipient/get-recipient-by-token', () => ({
  getRecipientByToken: vi.fn(async ({ token }: { token: string }) => ({ token, email: 'signer@example.com' })),
}));
vi.mock('@documenso/lib/server-only/organisation/get-organisation-claims', () => ({
  getOrganisationClaimByTeamId: vi.fn(async () => ({ flags: {} })),
}));
vi.mock('~/components/embed/multisign/multi-sign-document-list', () => ({ MultiSignDocumentList: () => null }));
vi.mock('~/components/embed/multisign/multi-sign-document-signing-view', () => ({
  MultiSignDocumentSigningView: () => null,
}));
vi.mock('~/components/general/document/completed-link-expired', () => ({ CompletedLinkExpired: () => null }));

const { loader } = await import('./v1+/multisign+/_index');

const OWNER_ID = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

const documents: Record<string, object> = {
  expired: { status: DocumentStatus.COMPLETED, completedAt: new Date(Date.now() - 8 * DAY_MS) },
  recent: { status: DocumentStatus.COMPLETED, completedAt: new Date(Date.now() - 6 * DAY_MS) },
  pending: { status: DocumentStatus.PENDING, completedAt: null },
};

const load = async (query: string, user: { id: number; email: string } | null = null) => {
  userMock.mockReturnValue(user);

  const response = await loader({ request: new Request(`http://localhost/embed/v1/multisign${query}`) } as never);
  const body = await response.text();
  const { envelopes, expiredSignInPath } = JSON.parse(body).json;

  return {
    body,
    tokens: envelopes.map((envelope: { recipient: { token: string } }) => envelope.recipient.token),
    expiredSignInPath,
  };
};

describe('multisign embed completed-link window', () => {
  beforeEach(() => {
    documentMock.mockImplementation((token: string) => ({
      ...documents[token],
      userId: OWNER_ID,
      teamId: 2,
      qrToken: `qr_${token}`,
    }));
  });

  it('past 7 days a logged-out visitor or a stranger gets the expired state and no document data', async () => {
    for (const user of [null, { id: 9, email: 'stranger@example.com' }]) {
      const { body, tokens, expiredSignInPath } = await load('?token=expired', user);

      expect(tokens).toEqual([]);
      expect(body).not.toContain('qr_expired');
      expect(expiredSignInPath).toBe(`/signin?returnTo=${encodeURIComponent('/embed/v1/multisign?token=expired')}`);
    }
  });

  it('past 7 days the owner and the recipient still get the document', async () => {
    for (const user of [
      { id: OWNER_ID, email: 'owner@example.com' },
      { id: 9, email: 'signer@example.com' },
    ]) {
      expect(await load('?token=expired', user)).toMatchObject({ tokens: ['expired'], expiredSignInPath: null });
    }
  });

  it('a bundle drops only its expired documents, so the rest can still be signed', async () => {
    const { body, tokens, expiredSignInPath } = await load('?token=expired&token=pending&token=recent');

    expect(tokens).toEqual(['pending', 'recent']);
    expect(body).not.toContain('qr_expired');
    expect(expiredSignInPath).toBeNull();
  });
});
