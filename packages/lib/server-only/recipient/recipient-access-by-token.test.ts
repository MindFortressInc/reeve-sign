import { DocumentStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { recipientFindFirstMock, userFindFirstMock } = vi.hoisted(() => ({
  recipientFindFirstMock: vi.fn(),
  userFindFirstMock: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: { recipient: { findFirst: recipientFindFirstMock }, user: { findFirst: userFindFirstMock } },
}));

import { COMPLETED_LINK_TTL_DAYS } from './completed-link-access';
import { hasRecipientAccessByToken } from './recipient-access-by-token';

const OWNER_ID = 1;
const RECIPIENT_USER_ID = 42;
const SOMEONE_ELSE_ID = 43;

const DAY_MS = 24 * 60 * 60 * 1000;

const ACCOUNT_REQUIRED = { accessAuth: ['ACCOUNT'], actionAuth: [] };

const envelope = {
  authOptions: null,
  userId: OWNER_ID,
  status: DocumentStatus.PENDING,
  completedAt: null,
  directLink: null,
};

const recipient = {
  id: 7,
  envelopeId: 'envelope_1',
  token: 'signer-token',
  email: 'signer@example.com',
  authOptions: ACCOUNT_REQUIRED,
  envelope,
};

const hasAccess = async (userId?: number) => await hasRecipientAccessByToken({ token: recipient.token, userId });

describe('hasRecipientAccessByToken (DEV-23388)', () => {
  beforeEach(() => {
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });
  });

  it('refuses an unknown token', async () => {
    recipientFindFirstMock.mockResolvedValue(null);

    expect(await hasAccess(RECIPIENT_USER_ID)).toBe(false);
  });

  it('lets the owner in past the completed-link window only, as the completed page does', async () => {
    const completedDaysAgo = (days: number) => ({
      ...recipient,
      envelope: {
        ...envelope,
        status: DocumentStatus.COMPLETED,
        completedAt: new Date(Date.now() - days * DAY_MS),
      },
    });

    recipientFindFirstMock.mockResolvedValue(completedDaysAgo(COMPLETED_LINK_TTL_DAYS - 1));
    expect(await hasAccess(OWNER_ID)).toBe(false);

    recipientFindFirstMock.mockResolvedValue(completedDaysAgo(COMPLETED_LINK_TTL_DAYS + 1));
    expect(await hasAccess(OWNER_ID)).toBe(true);
    expect(await hasAccess(SOMEONE_ELSE_ID)).toBe(false);
  });

  it('a direct link needs any account, whether the template or its direct recipient requires one', async () => {
    const directRecipient = {
      ...recipient,
      envelope: { ...envelope, directLink: { directTemplateRecipientId: recipient.id, enabled: true } },
    };

    const templateRequires = {
      ...directRecipient,
      authOptions: null,
      envelope: {
        ...directRecipient.envelope,
        authOptions: { globalAccessAuth: ['ACCOUNT'], globalActionAuth: [] },
      },
    };

    for (const row of [directRecipient, templateRequires]) {
      recipientFindFirstMock.mockResolvedValue(row);

      expect(await hasAccess()).toBe(false);
      expect(await hasAccess(SOMEONE_ELSE_ID)).toBe(true);
    }

    recipientFindFirstMock.mockResolvedValue({ ...directRecipient, authOptions: null });
    expect(await hasAccess()).toBe(true);

    recipientFindFirstMock.mockResolvedValue({
      ...recipient,
      envelope: { ...envelope, directLink: { directTemplateRecipientId: recipient.id, enabled: false } },
    });
    expect(await hasAccess(SOMEONE_ELSE_ID)).toBe(false);
  });
});
