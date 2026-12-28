import { prisma } from '@documenso/prisma';
import { seedPendingDocumentWithFullFields } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, type Page, test } from '@playwright/test';
import { DocumentStatus, FieldType, SigningStatus } from '@prisma/client';

import { signSignaturePad } from '../fixtures/signature';

/**
 * DEV-21707: a signer with no email (reached by text, Slack or a copied link)
 * opens the link, signs, and finishes. The finish dialog offers an optional
 * email; left blank the document still seals, and if given it is saved on the
 * recipient.
 *
 * `seedPendingDocumentWithFullFields` builds a V1 envelope, the same shape
 * `/api/v2/document/create` makes, so this drives `document-signing-page-view-v1`.
 */

const SIGNER_NAME = 'Jeremy Kaufman';

const seedBlankEmailSigner = async (internalVersion: 1 | 2 = 1) => {
  const { user, team } = await seedUser();

  const { document, recipients } = await seedPendingDocumentWithFullFields({
    owner: user,
    teamId: team.id,
    recipients: [SIGNER_NAME],
    recipientsCreateOptions: [{ email: '', name: SIGNER_NAME }],
    fields: [FieldType.SIGNATURE],
    updateDocumentOptions: { internalVersion },
  });

  return { document, recipient: recipients[0] };
};

const signAndOpenFinishDialog = async (
  page: Page,
  recipient: Awaited<ReturnType<typeof seedBlankEmailSigner>>['recipient'],
) => {
  await page.goto(`/sign/${recipient.token}`);
  await expect(page.getByRole('heading', { name: 'Sign Document' })).toBeVisible();

  await signSignaturePad(page);

  for (const field of recipient.fields) {
    await page.locator(`#field-${field.id}`).getByRole('button').click();
    await expect(page.locator(`#field-${field.id}`)).toHaveAttribute('data-inserted', 'true');
  }

  await page.getByRole('button', { name: 'Complete' }).click();

  await expect(page.getByLabel('Your Email (Optional)')).toBeVisible();
};

test('[DEV-21707]: a signer with no email skips the optional email and the document seals', async ({ page }) => {
  const { document, recipient } = await seedBlankEmailSigner();

  await signAndOpenFinishDialog(page, recipient);

  await page.getByRole('button', { name: 'Sign' }).click();
  await page.waitForURL(`/sign/${recipient.token}/complete`);

  // No email was given, so the page must not promise an emailed copy.
  await expect(page.getByText(/download the signed document below|can be downloaded here shortly/)).toBeVisible();
  await expect(page.getByText(/email copy/)).toHaveCount(0);

  await expect(async () => {
    const envelope = await prisma.envelope.findUniqueOrThrow({
      where: { id: document.id },
      include: { recipients: true },
    });

    expect(envelope.status).toBe(DocumentStatus.COMPLETED);
    expect(envelope.recipients[0].signingStatus).toBe(SigningStatus.SIGNED);
    expect(envelope.recipients[0].email).toBe('');
  }).toPass();
});

test('[DEV-21707]: a signer with no email gives one at the end and it is saved', async ({ page }) => {
  const { document, recipient } = await seedBlankEmailSigner();

  await signAndOpenFinishDialog(page, recipient);

  await page.getByLabel('Your Email (Optional)').fill('kaufman@example.com');
  await page.getByRole('button', { name: 'Sign' }).click();
  await page.waitForURL(`/sign/${recipient.token}/complete`);

  await expect(async () => {
    const envelope = await prisma.envelope.findUniqueOrThrow({
      where: { id: document.id },
      include: { recipients: true },
    });

    expect(envelope.status).toBe(DocumentStatus.COMPLETED);
    expect(envelope.recipients[0].email).toBe('kaufman@example.com');
  }).toPass();
});

test('[DEV-21707]: an invalid optional email is refused with a visible message', async ({ page }) => {
  const { recipient } = await seedBlankEmailSigner();

  await signAndOpenFinishDialog(page, recipient);

  await page.getByLabel('Your Email (Optional)').fill('not-an-email');
  await page.getByRole('button', { name: 'Sign' }).click();

  await expect(page.getByText('Invalid email')).toBeVisible();
  await expect(page).not.toHaveURL(`/sign/${recipient.token}/complete`);
});

test('[DEV-21707]: a V2 envelope signer with no email skips the optional email and the document seals', async ({
  page,
}) => {
  const { document, recipient } = await seedBlankEmailSigner(2);
  const [signatureField] = recipient.fields;

  await page.goto(`/sign/${recipient.token}`);

  const canvas = page.locator('.konva-container canvas').first();
  await expect(canvas).toBeVisible({ timeout: 30_000 });

  await page.getByTestId('signature-pad-dialog-button').filter({ visible: true }).click();
  await page.getByRole('tab', { name: 'Type' }).click();
  await page.getByTestId('signature-pad-type-input').fill('Signature');
  await page.getByRole('button', { name: 'Next' }).click();

  const canvasBox = await canvas.boundingBox();

  if (!canvasBox) {
    throw new Error('Canvas bounding box not found');
  }

  const x =
    (Number(signatureField.positionX) / 100) * canvasBox.width +
    ((Number(signatureField.width) / 100) * canvasBox.width) / 2;
  const y =
    (Number(signatureField.positionY) / 100) * canvasBox.height +
    ((Number(signatureField.height) / 100) * canvasBox.height) / 2;

  await canvas.click({ position: { x, y } });
  await expect(page.getByText('One step left: press Complete to finish').first()).toBeVisible({ timeout: 10_000 });

  await page.getByRole('button', { name: 'Complete' }).filter({ visible: true }).click();
  await expect(page.getByLabel('Your Email (Optional)')).toBeVisible();

  await page.getByRole('button', { name: 'Sign' }).click();
  await page.waitForURL(`/sign/${recipient.token}/complete`);

  await expect(async () => {
    const envelope = await prisma.envelope.findUniqueOrThrow({
      where: { id: document.id },
      include: { recipients: true },
    });

    expect(envelope.status).toBe(DocumentStatus.COMPLETED);
    expect(envelope.recipients[0].email).toBe('');
  }).toPass();
});
