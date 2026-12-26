import { API_V2_BETA_URL, NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';
import { createDocumentAuthOptions } from '@documenso/lib/utils/document-auth';
import { prisma } from '@documenso/prisma';
import { seedCompletedDocument, seedPendingDocument } from '@documenso/prisma/seed/documents';
import { seedTeamEmail } from '@documenso/prisma/seed/teams';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';
import { nanoid } from 'nanoid';

import { apiSignin, apiSignout } from '../fixtures/authentication';
import { openDropdownMenu } from '../fixtures/generic';

/**
 * DEV-23388: the routes that serve a document for a signing token need the
 * recipient's account when the document requires one, not the link alone. The
 * two field-file routes need S3, which this suite has not got; they are covered
 * with the rest in apps/remix/server/recipient-token-access.test.ts.
 */

const getTrpcUrl = (procedure: string, input: unknown) =>
  `/api/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;

test("[DOCUMENT_AUTH]: the token routes need the recipient's account when one is required", async ({ page }) => {
  const { user: sender, team } = await seedUser();
  const { user: recipient, team: recipientTeam } = await seedUser();

  const document = await seedPendingDocument(sender, team.id, [recipient], {
    createDocumentOptions: {
      authOptions: createDocumentAuthOptions({ globalAccessAuth: ['ACCOUNT'], globalActionAuth: [] }),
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

  const expectStatuses = async (status: number) => {
    for (const url of urls) {
      const response = await page.context().request.get(`${NEXT_PUBLIC_WEBAPP_URL()}${url}`);

      expect(response.status(), url).toBe(status);
    }
  };

  await expectStatuses(404);

  const { token: apiToken } = await createApiToken({
    userId: recipient.id,
    teamId: recipientTeam.id,
    tokenName: 'Recipient team API token',
    expiresIn: null,
  });
  const attachmentPath = `${NEXT_PUBLIC_WEBAPP_URL()}${API_V2_BETA_URL}/envelope/attachment`;
  const attachmentResponse = await page.context().request.get(attachmentPath, {
    headers: { Authorization: `Bearer ${apiToken}` },
    params: { envelopeId: document.id, token },
  });
  expect(attachmentResponse.status()).toBe(404);

  await apiSignin({ page, email: sender.email });
  await expectStatuses(404);

  await apiSignout({ page });
  await apiSignin({ page, email: recipient.email });
  await expectStatuses(200);
});

test('[DOCUMENT_AUTH]: the owner still downloads a document sent to their team email', async ({ page }) => {
  const { user: owner, team } = await seedUser();
  const teamEmail = `team-${nanoid()}@test.documenso.com`.toLowerCase();

  await seedTeamEmail({ email: teamEmail, teamId: team.id });
  await seedCompletedDocument(owner, team.id, [teamEmail], {
    createDocumentOptions: {
      completedAt: new Date(),
      authOptions: createDocumentAuthOptions({ globalAccessAuth: ['ACCOUNT'], globalActionAuth: [] }),
    },
  });

  await apiSignin({ page, email: owner.email, redirectPath: `/t/${team.url}/documents` });
  await page.getByRole('button', { name: 'Download' }).click();

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Signed' }).click();
  await downloadPromise;
});

test('[DOCUMENT_AUTH]: the download menu uses the viewer’s own token', async ({ page }) => {
  const { user: sender, team: senderTeam } = await seedUser();
  const { user: viewer, team } = await seedUser();
  const teamEmail = `team-${nanoid()}@test.documenso.com`.toLowerCase();

  await seedTeamEmail({ email: teamEmail, teamId: team.id });
  await seedCompletedDocument(sender, senderTeam.id, [teamEmail, viewer], {
    createDocumentOptions: {
      completedAt: new Date(),
      authOptions: createDocumentAuthOptions({ globalAccessAuth: ['ACCOUNT'], globalActionAuth: [] }),
    },
  });

  await apiSignin({ page, email: viewer.email, redirectPath: `/t/${team.url}/documents` });
  await openDropdownMenu(page, page.getByTestId('document-table-action-btn').first());
  await page.getByRole('menuitem', { name: 'Download' }).click();
  await expect(page.getByRole('button', { name: 'Signed' })).toBeVisible();
});
