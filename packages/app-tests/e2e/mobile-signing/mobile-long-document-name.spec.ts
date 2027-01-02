import { seedPendingDocumentWithFullFields } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';
import { FieldType } from '@prisma/client';

import { assertFullyOnScreen } from '../fixtures/mobile-signature';

const VIEWPORT = { width: 375, height: 812 };
const LONG_TITLE = `${'Client_Intake_and_Waiver_'.repeat(4).slice(0, 96)}.pdf`;

test('[DEV-23801]: the "Are you sure?" pop-up fits on screen when the document has a long name without spaces', async ({
  page,
}) => {
  const { user, team } = await seedUser({ isPersonalOrganisation: true });

  // V2 fills in the date itself, so finishing is the only step left.
  const { recipients } = await seedPendingDocumentWithFullFields({
    owner: user,
    recipients: ['long-name-signer@example.com'],
    recipientsCreateOptions: [{ name: 'Test Signer' }],
    fields: [FieldType.DATE],
    updateDocumentOptions: { internalVersion: 2, title: LONG_TITLE },
    teamId: team.id,
  });

  await page.setViewportSize(VIEWPORT);
  await page.goto(`/sign/${recipients[0].token}`);

  const dialog = page.getByRole('dialog');

  // A click before the page is interactive does nothing, so press until the dialog opens.
  await expect(async () => {
    await page
      .getByRole('button', { name: 'Complete', exact: true })
      .filter({ visible: true })
      .click({ timeout: 2_000 });
    await expect(dialog).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });

  const parts = {
    heading: dialog.getByRole('heading', { name: 'Are you sure?' }),
    'document name': dialog.getByText(LONG_TITLE),
    'Cancel button': dialog.getByRole('button', { name: 'Cancel', exact: true }),
    'Sign button': dialog.getByRole('button', { name: 'Sign', exact: true }),
  };

  for (const [label, part] of Object.entries(parts)) {
    await expect(part).toBeVisible();

    const box = await part.boundingBox();

    if (!box) {
      throw new Error(`${label} could not be measured`);
    }

    assertFullyOnScreen(box, VIEWPORT, label);
  }

  // The box can fit while the text inside it spills out.
  const isNameContained = await parts['document name'].evaluate((el) => el.scrollWidth <= el.clientWidth);
  expect(isNameContained).toBe(true);
});
