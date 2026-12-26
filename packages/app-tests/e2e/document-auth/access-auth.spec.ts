import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createDocumentAuthOptions } from '@documenso/lib/utils/document-auth';
import { mapSecondaryIdToDocumentId } from '@documenso/lib/utils/envelope';
import { prisma } from '@documenso/prisma';
import { seedPendingDocument, seedPendingDocumentWithFullFields } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';
import { FieldType } from '@prisma/client';

import { apiSignin, apiSignout, checkSessionValid } from '../fixtures/authentication';

test('[DOCUMENT_AUTH]: should grant access when not required', async ({ page }) => {
  const { user, team } = await seedUser();

  const { user: recipientWithAccount } = await seedUser();

  const document = await seedPendingDocument(user, team.id, [
    recipientWithAccount,
    'recipientwithoutaccount@documenso.com',
  ]);

  const recipients = await prisma.recipient.findMany({
    where: {
      envelopeId: document.id,
    },
  });

  const tokens = recipients.map((recipient) => recipient.token);

  for (const token of tokens) {
    await page.goto(`/sign/${token}`);
    await expect(page.getByRole('heading', { name: 'Sign Document' })).toBeVisible();
  }
});

test('[DOCUMENT_AUTH]: should allow or deny access when required', async ({ page }) => {
  const { user, team } = await seedUser();

  const { user: recipientWithAccount } = await seedUser();

  const document = await seedPendingDocument(
    user,
    team.id,
    [recipientWithAccount, 'recipientwithoutaccount@documenso.com'],
    {
      createDocumentOptions: {
        authOptions: createDocumentAuthOptions({
          globalAccessAuth: ['ACCOUNT'],
          globalActionAuth: [],
        }),
      },
    },
  );

  const recipients = await prisma.recipient.findMany({
    where: {
      envelopeId: document.id,
    },
  });

  const completionResponse = await page.request.post(
    `${NEXT_PUBLIC_WEBAPP_URL()}/api/trpc/recipient.completeDocumentWithToken`,
    {
      data: {
        json: { token: recipients[0].token, documentId: mapSecondaryIdToDocumentId(document.secondaryId) },
      },
    },
  );
  expect(completionResponse.status()).toBe(401);

  // Check that both are denied access.
  for (const recipient of recipients) {
    const { email, token } = recipient;

    await page.goto(`/sign/${token}`);
    await expect(page.getByRole('heading', { name: 'Authentication required' })).toBeVisible();
    await expect(page.getByRole('paragraph')).toContainText(email);
  }

  await apiSignin({
    page,
    email: recipientWithAccount.email,
  });

  // Check that the one logged in is granted access.
  for (const recipient of recipients) {
    const { email, token } = recipient;

    await page.goto(`/sign/${token}`);

    // Recipient should be granted access.
    if (recipient.email === recipientWithAccount.email) {
      await expect(page.getByRole('heading', { name: 'Sign Document' })).toBeVisible();
    }

    // Recipient should still be denied.
    if (recipient.email !== recipientWithAccount.email) {
      await expect(page.getByRole('heading', { name: 'Authentication required' })).toBeVisible();
      await expect(page.getByRole('paragraph')).toContainText(email);
    }
  }
});

// DEV-21710: the field routes are public, so they must check access themselves
// for a caller who has the link but never loads the signing page.
for (const { action, procedure, internalVersion, input, insertedBefore } of [
  {
    action: 'signing a V1 field',
    procedure: 'field.signFieldWithToken',
    internalVersion: 1,
    input: { value: 'TEXT', isBase64: false },
    insertedBefore: false,
  },
  {
    action: 'clearing a V1 field',
    procedure: 'field.removeSignedFieldWithToken',
    internalVersion: 1,
    input: {},
    insertedBefore: true,
  },
  {
    action: 'signing a V2 field',
    procedure: 'envelope.field.sign',
    internalVersion: 2,
    input: { fieldValue: { type: FieldType.TEXT, value: 'TEXT' } },
    insertedBefore: false,
  },
  {
    action: 'clearing a V2 field',
    procedure: 'envelope.field.sign',
    internalVersion: 2,
    input: { fieldValue: { type: FieldType.TEXT, value: null } },
    insertedBefore: true,
  },
]) {
  test(`[DOCUMENT_AUTH]: ${action} directly needs the recipient's account`, async ({ page }) => {
    const { user: sender, team } = await seedUser();
    const { user: recipientWithAccount } = await seedUser();

    const { recipients } = await seedPendingDocumentWithFullFields({
      owner: sender,
      teamId: team.id,
      recipients: [recipientWithAccount],
      fields: [FieldType.TEXT],
      updateDocumentOptions: {
        internalVersion,
        authOptions: createDocumentAuthOptions({
          globalAccessAuth: ['ACCOUNT'],
          globalActionAuth: [],
        }),
      },
    });

    const { token, fields } = recipients[0];
    const [field] = fields;

    await prisma.field.update({ where: { id: field.id }, data: { inserted: insertedBefore } });

    const callRoute = async () =>
      await page.context().request.post(`${NEXT_PUBLIC_WEBAPP_URL()}/api/trpc/${procedure}`, {
        headers: { 'content-type': 'application/json' },
        data: JSON.stringify({ json: { token, fieldId: field.id, ...input } }),
      });

    const isInserted = async () => (await prisma.field.findUniqueOrThrow({ where: { id: field.id } })).inserted;

    // Signed out.
    expect((await callRoute()).status()).toBe(401);
    expect(await isInserted()).toBe(insertedBefore);

    // Signed in as somebody else.
    await apiSignin({ page, email: sender.email });
    expect(await checkSessionValid(page)).toBe(true);
    expect((await callRoute()).status()).toBe(401);
    expect(await isInserted()).toBe(insertedBefore);

    // Signed in as the recipient.
    await apiSignout({ page });
    await apiSignin({ page, email: recipientWithAccount.email });
    expect((await callRoute()).status()).toBe(200);
    expect(await isInserted()).toBe(!insertedBefore);
  });
}
