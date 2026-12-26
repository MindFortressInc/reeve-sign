import { prisma } from '@documenso/prisma';
import { seedPendingDocumentWithFullFields } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, type Page, test } from '@playwright/test';
import { FieldType, SigningStatus } from '@prisma/client';

import { apiSignin } from '../fixtures/authentication';
import { signSignaturePad } from '../fixtures/signature';

/**
 * DEV-22603: a signer can fill in every field and leave without finishing.
 * These drive the V1 signing page, which every document Reeve makes from an
 * uploaded PDF opens in, unless a test asks for V2.
 */

const COMPLETE_ROUTE = '**/api/trpc/recipient.completeDocumentWithToken*';
const ONE_STEP_LEFT = 'One step left: press Complete to finish';

const seedDocument = async (options: Partial<Parameters<typeof seedPendingDocumentWithFullFields>[0]> = {}) => {
  const { user, team } = await seedUser();

  const { document, recipients } = await seedPendingDocumentWithFullFields({
    owner: user,
    teamId: team.id,
    recipients: ['unfinished-signer@example.com'],
    recipientsCreateOptions: [{ name: 'Test Signer' }],
    fields: [FieldType.SIGNATURE, FieldType.DATE],
    ...options,
  });

  return { user, team, document, recipient: recipients[0] };
};

type SeededRecipient = Awaited<ReturnType<typeof seedDocument>>['recipient'];

const fillEveryField = async (page: Page, recipient: SeededRecipient) => {
  await page.goto(`/sign/${recipient.token}`);
  await expect(page.getByRole('heading', { name: 'Sign Document' })).toBeVisible();
  await expect(page.getByText(ONE_STEP_LEFT)).toHaveCount(0);

  await signSignaturePad(page);

  for (const field of recipient.fields) {
    await page.locator(`#field-${field.id}`).getByRole('button').click();
    await expect(page.locator(`#field-${field.id}`)).toHaveAttribute('data-inserted', 'true');
  }

  await expect(page.getByText(ONE_STEP_LEFT)).toBeVisible();
};

const pressCompleteAndConfirm = async (page: Page) => {
  const signButton = page.getByRole('button', { name: 'Sign', exact: true });

  // A click before the page is interactive does nothing, so press until the dialog opens.
  await expect(async () => {
    await page.getByRole('button', { name: 'Complete' }).click({ timeout: 2_000 });
    await expect(signButton).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });

  await signButton.click();
};

const getSigningStatus = async (recipient: SeededRecipient) => {
  const { signingStatus } = await prisma.recipient.findUniqueOrThrow({ where: { id: recipient.id } });

  return signingStatus;
};

test('[DEV-22603]: a failed completion says the document is not finished, and a retry finishes it', async ({ page }) => {
  const { recipient } = await seedDocument();

  await fillEveryField(page, recipient);

  await page.route(COMPLETE_ROUTE, async (route) => await route.abort());
  await pressCompleteAndConfirm(page);

  await expect(page.getByText("This document isn't finished yet")).toBeVisible();
  await expect(page).not.toHaveURL(`/sign/${recipient.token}/complete`);
  expect(await getSigningStatus(recipient)).toBe(SigningStatus.NOT_SIGNED);

  await page.unroute(COMPLETE_ROUTE);
  await page.getByRole('button', { name: 'Sign', exact: true }).click();

  await page.waitForURL(`/sign/${recipient.token}/complete`);
  expect(await getSigningStatus(recipient)).toBe(SigningStatus.SIGNED);
});

test('[DEV-22603]: a signer who already finished elsewhere is sent to the completed page, not shown an error', async ({
  page,
  context,
}) => {
  const { recipient } = await seedDocument();

  await fillEveryField(page, recipient);

  const otherTab = await context.newPage();
  await otherTab.goto(`/sign/${recipient.token}`);
  await pressCompleteAndConfirm(otherTab);
  await otherTab.waitForURL(`/sign/${recipient.token}/complete`);

  await pressCompleteAndConfirm(page);
  await page.waitForURL(`/sign/${recipient.token}/complete`);
});

test('[DEV-22603]: a V2 signer who already finished elsewhere is sent to the completed page, not shown an error', async ({
  page,
  context,
}) => {
  // V2 fills in the date itself, so finishing is the only step left.
  const { recipient } = await seedDocument({
    fields: [FieldType.DATE],
    updateDocumentOptions: { internalVersion: 2 },
  });

  await page.goto(`/sign/${recipient.token}`);
  await expect(page.getByText(ONE_STEP_LEFT).first()).toBeVisible();

  const otherTab = await context.newPage();
  await otherTab.goto(`/sign/${recipient.token}`);
  await pressCompleteAndConfirm(otherTab);
  await otherTab.waitForURL(`/sign/${recipient.token}/complete`);

  await pressCompleteAndConfirm(page);
  await page.waitForURL(`/sign/${recipient.token}/complete`);
  await expect(page.getByText('Document Signed')).toBeVisible();
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
});

test('[DEV-22603]: the sender sees that a signer filled in everything but did not finish', async ({ page }) => {
  const { user, team, document, recipient } = await seedDocument();

  await apiSignin({ page, email: user.email, redirectPath: `/t/${team.url}/documents/${document.id}` });
  await expect(page.getByText('Pending', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Filled in, not finished')).toHaveCount(0);

  await prisma.field.updateMany({ where: { recipientId: recipient.id }, data: { inserted: true } });
  await page.reload();

  await expect(page.getByText('Filled in, not finished')).toBeVisible();
  expect(await getSigningStatus(recipient)).toBe(SigningStatus.NOT_SIGNED);
});

test('[DEV-22603]: the sender still sees when the link of a signer who did not finish expires', async ({ page }) => {
  const { user, team, document, recipient } = await seedDocument();

  await prisma.field.updateMany({ where: { recipientId: recipient.id }, data: { inserted: true } });
  await prisma.recipient.update({
    where: { id: recipient.id },
    data: { expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
  });

  await apiSignin({ page, email: user.email, redirectPath: `/t/${team.url}/documents/${document.id}` });

  // A hover before the page is interactive does nothing, so hover until the popover opens.
  await expect(async () => {
    await page.mouse.move(0, 0);
    await page.getByText('Filled in, not finished').hover({ timeout: 2_000 });
    await expect(page.getByText(/^Expires /)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
});
