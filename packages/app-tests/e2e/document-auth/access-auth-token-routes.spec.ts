import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createDocumentAuthOptions } from '@documenso/lib/utils/document-auth';
import { prisma } from '@documenso/prisma';
import { seedPendingDocument } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, type Page, test } from '@playwright/test';

import { apiSignin, apiSignout } from '../fixtures/authentication';

/**
 * DEV-23388: the routes that serve a document for a signing token need the
 * recipient's account when the document requires one, not the link alone. The
 * two field-file routes need S3, which this suite has not got; they are covered
 * with the rest in apps/remix/server/recipient-token-access.test.ts.
 */

const getTrpcUrl = (procedure: string, input: unknown) =>
  `/api/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;

const seedDocumentUrls = async (globalAccessAuth: 'ACCOUNT'[]) => {
  const { user: sender, team } = await seedUser();
  const { user: recipient } = await seedUser();

  const document = await seedPendingDocument(sender, team.id, [recipient], {
    createDocumentOptions: {
      authOptions: createDocumentAuthOptions({ globalAccessAuth, globalActionAuth: [] }),
    },
  });

  const { token } = document.recipients[0];

  const item = await prisma.envelopeItem.findFirstOrThrow({ where: { envelopeId: document.id } });

  const urls = [
    `/api/files/token/${token}/envelopeItem/${item.id}`,
    `/api/files/token/${token}/envelopeItem/${item.id}/download/signed`,
    `/api/files/token/${token}/envelope/${document.id}/envelopeItem/${item.id}/dataId/${item.documentDataId}/current/item.pdf`,
    getTrpcUrl('envelope.item.getManyByToken', { envelopeId: document.id, access: { type: 'recipient', token } }),
    getTrpcUrl('envelope.attachment.find', { envelopeId: document.id, token }),
  ];

  return { sender, recipient, urls };
};

const expectStatuses = async (page: Page, urls: string[], status: number) => {
  for (const url of urls) {
    const response = await page.context().request.get(`${NEXT_PUBLIC_WEBAPP_URL()}${url}`);

    expect(response.status(), url).toBe(status);
  }
};

test("[DOCUMENT_AUTH]: the token routes need the recipient's account when one is required", async ({ page }) => {
  const { sender, recipient, urls } = await seedDocumentUrls(['ACCOUNT']);

  await expectStatuses(page, urls, 404);

  await apiSignin({ page, email: sender.email });
  await expectStatuses(page, urls, 404);

  await apiSignout({ page });
  await apiSignin({ page, email: recipient.email });
  await expectStatuses(page, urls, 200);
});

test('[DOCUMENT_AUTH]: the token routes open with the link alone when no account is required', async ({ page }) => {
  const { urls } = await seedDocumentUrls([]);

  await expectStatuses(page, urls, 200);
});
