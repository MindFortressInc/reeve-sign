import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';
import { mapSecondaryIdToTemplateId } from '@documenso/lib/utils/envelope';
import { prisma } from '@documenso/prisma';
import { FieldType, RecipientRole } from '@documenso/prisma/client';
import { seedTemplate } from '@documenso/prisma/seed/templates';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';

const baseUrl = `${NEXT_PUBLIC_WEBAPP_URL()}/api/v2-beta`;
const unsupported = /FILE_UPLOAD.*V2 envelopes/;
const uploadField = {
  type: FieldType.FILE_UPLOAD,
  pageNumber: 1,
  pageX: 10,
  pageY: 10,
  width: 20,
  height: 10,
};

const seedAuthor = async () => {
  const { user, team } = await seedUser();
  const { token } = await createApiToken({
    userId: user.id,
    teamId: team.id,
    tokenName: 'field version test',
    expiresIn: null,
  });

  return { userId: user.id, teamId: team.id, headers: { Authorization: `Bearer ${token}` } };
};

for (const internalVersion of [1, 2] as const) {
  test(`validates file upload fields on V${internalVersion} templates`, async ({ request }) => {
    const { headers, ...author } = await seedAuthor();
    const template = await seedTemplate({ ...author, internalVersion });
    const recipientId = template.recipients[0].id;

    const response = await request.post(`${baseUrl}/template/field/create-many`, {
      headers,
      data: {
        templateId: mapSecondaryIdToTemplateId(template.secondaryId),
        fields: [
          { ...uploadField, recipientId, type: FieldType.SIGNATURE },
          { ...uploadField, recipientId },
        ],
      },
    });

    expect(response.status()).toBe(internalVersion === 1 ? 400 : 200);
    if (internalVersion === 1) {
      expect(await response.text()).toMatch(unsupported);
    }
    expect(await prisma.field.count({ where: { envelopeId: template.id } })).toBe(internalVersion === 1 ? 0 : 2);
  });
}

test('validates inline V1 document fields before reading the PDF', async ({ request }) => {
  const { headers } = await seedAuthor();
  const formData = new FormData();

  formData.append('file', new File(['invalid PDF'], 'invalid.pdf', { type: 'application/pdf' }));
  formData.append(
    'payload',
    JSON.stringify({
      title: 'V1 file upload',
      recipients: [{ email: 'signer@example.com', name: 'Signer', role: RecipientRole.SIGNER, fields: [uploadField] }],
    }),
  );

  const response = await request.post(`${baseUrl}/document/create`, { headers, multipart: formData });

  expect(response.status()).toBe(400);
  expect(await response.text()).toMatch(unsupported);
});

const seedLegacyUploadField = async () => {
  const { headers, ...author } = await seedAuthor();
  const template = await seedTemplate(author);
  const templateId = mapSecondaryIdToTemplateId(template.secondaryId);
  const field = await prisma.field.create({
    data: {
      envelopeId: template.id,
      envelopeItemId: template.envelopeItems[0].id,
      recipientId: template.recipients[0].id,
      type: FieldType.FILE_UPLOAD,
      page: 1,
      positionX: 10,
      positionY: 10,
      width: 20,
      height: 10,
      customText: '',
      inserted: false,
    },
  });

  return { headers, templateId, fieldId: field.id };
};

test('allows an explicit same-type edit of a legacy field', async ({ request }) => {
  const { headers, templateId, fieldId } = await seedLegacyUploadField();
  const response = await request.post(`${baseUrl}/template/field/update`, {
    headers,
    data: { templateId, field: { id: fieldId, type: FieldType.FILE_UPLOAD, pageX: 25 } },
  });
  expect(response.status()).toBe(200);
});

test('refuses to copy a legacy file upload into a new V1 template', async ({ request }) => {
  const { headers, templateId } = await seedLegacyUploadField();
  const response = await request.post(`${baseUrl}/template/duplicate`, { headers, data: { templateId } });
  expect(response.status()).toBe(400);
  expect(await response.text()).toMatch(unsupported);
});
