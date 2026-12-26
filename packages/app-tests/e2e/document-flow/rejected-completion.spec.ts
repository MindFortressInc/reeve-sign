import { prisma } from '@documenso/prisma';
import { seedPendingDocument } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';
import { DocumentStatus, SigningStatus } from '@prisma/client';

test('[DEV-21712]: a signer with an email is told when another recipient rejected the document', async ({ page }) => {
  const { user, team } = await seedUser();

  const { recipients } = await seedPendingDocument(user, team.id, ['signer-1@example.com', 'signer-2@example.com'], {
    createDocumentOptions: { status: DocumentStatus.REJECTED },
  });

  const [signer, rejecter] = recipients;

  await prisma.recipient.update({ where: { id: signer.id }, data: { signingStatus: SigningStatus.SIGNED } });
  await prisma.recipient.update({ where: { id: rejecter.id }, data: { signingStatus: SigningStatus.REJECTED } });

  await page.goto(`/sign/${signer.token}/complete`);

  await expect(page.getByText('Document rejected', { exact: true })).toBeVisible();
  await expect(page.getByText('This document was rejected, so it will not be completed.')).toBeVisible();
  await expect(page.getByText('Waiting for others to sign')).toHaveCount(0);
  await expect(page.getByText(/email copy/)).toHaveCount(0);
});
