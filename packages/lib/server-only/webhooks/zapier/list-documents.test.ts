import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findFirstMock } = vi.hoisted(() => ({ findFirstMock: vi.fn() }));

vi.mock('@documenso/prisma', () => ({ prisma: { envelope: { findFirst: findFirstMock } } }));

vi.mock('./validateApiToken', () => ({
  validateApiToken: vi.fn(() => Promise.resolve({ user: { id: 1 }, teamId: 7 })),
}));

vi.mock('../get-webhooks-by-team-id', () => ({
  getWebhooksByTeamId: vi.fn(() =>
    Promise.resolve([{ eventTriggers: ['DOCUMENT_SENT'], createdAt: new Date(), webhookUrl: 'https://example.com' }]),
  ),
}));

import { listDocumentsHandler } from './list-documents';

const TOKEN = 'live-signing-token';

describe('listDocumentsHandler', () => {
  beforeEach(() => {
    findFirstMock.mockResolvedValue({
      secondaryId: 'document_10',
      envelopeItems: [{ id: 'envelope_item_1' }],
      recipients: [{ id: 52, email: 'signer@example.com', name: 'Signer', token: TOKEN, sendStatus: 'SENT' }],
    });
  });

  it('lists the sample document without its signing tokens (DEV-23877)', async () => {
    const response = await listDocumentsHandler(
      new Request('https://sign.test/api/v1/zapier/list-documents', { headers: { authorization: 'api_test' } }),
    );

    const body = await response.json();

    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(body[0].payload.Recipient).toEqual([
      expect.objectContaining({ id: 52, email: 'signer@example.com', name: 'Signer', sendStatus: 'SENT' }),
    ]);
  });
});
