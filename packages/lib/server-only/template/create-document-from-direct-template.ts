import { nanoid, prefixedId } from '@documenso/lib/universal/id';
import { prisma } from '@documenso/prisma';
import type { TSignFieldWithTokenMutationSchema } from '@documenso/trpc/server/field-router/schema';
import type { Field, Signature } from '@prisma/client';
import {
  DocumentSigningOrder,
  DocumentSource,
  DocumentStatus,
  EnvelopeType,
  FieldType,
  Prisma,
  RecipientRole,
  SendStatus,
  SigningStatus,
  WebhookTriggerEvents,
} from '@prisma/client';
import { DateTime } from 'luxon';
import { match } from 'ts-pattern';
import { z } from 'zod';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { jobs } from '../../jobs/client';
import { DOCUMENT_AUDIT_LOG_TYPE, RECIPIENT_DIFF_TYPE } from '../../types/document-audit-logs';
import type { TRecipientActionAuthTypes } from '../../types/document-auth';
import { DocumentAccessAuth, DocumentAuth, ZRecipientAuthOptionsSchema } from '../../types/document-auth';
import { extractDerivedDocumentEmailSettings } from '../../types/document-email';
import type { TFieldFileUploadValue } from '../../types/field-file-upload';
import { isFieldFileUploadTmpKeyOwnedBy, parseFileUploadCustomText } from '../../types/field-file-upload';
import { mapEnvelopeToWebhookDocumentPayload, ZWebhookDocumentSchema } from '../../types/webhook-payload';
import type { ApiRequestMetadata } from '../../universal/extract-request-metadata';
import { getFileServerSide } from '../../universal/upload/get-file.server';
import { putPdfFileServerSide } from '../../universal/upload/put-file.server';
import { deleteS3File } from '../../universal/upload/server-actions';
import { fieldsContainUnsignedRequiredField, isRequiredField } from '../../utils/advanced-fields-helpers';
import { extractDerivedDocumentMeta } from '../../utils/document';
import type { CreateDocumentAuditLogDataResponse } from '../../utils/document-audit-logs';
import { createDocumentAuditLogData } from '../../utils/document-audit-logs';
import {
  createDocumentAuthOptions,
  createRecipientAuthOptions,
  extractDocumentAuthMethods,
  isDirectLinkAccountRequired,
} from '../../utils/document-auth';
import { mapSecondaryIdToTemplateId } from '../../utils/envelope';
import {
  assertValidFieldConditionGraph,
  extractFieldCondition,
  type FieldForConditionEvaluation,
  fieldsContainUnsignedRequiredVisibleField,
  isFieldVisible,
  remapFieldConditionReferences,
} from '../../utils/field-conditions';
import { assertFieldTypeSupportedByEnvelope } from '../../utils/fields';
import { isSameEmail } from '../../utils/same-email';
import { sendDocument } from '../document/send-document';
import { validateFieldAuth } from '../document/validate-field-auth';
import { incrementDocumentId } from '../envelope/increment-id';
import { finalizeFieldFileUpload } from '../field/finalize-field-file-upload';
import { isTextCodeRequired } from '../recipient/text-code-pass';
import { getTeamSettings } from '../team/get-team-settings';
import { triggerWebhook } from '../webhooks/trigger/trigger-webhook';

export type CreateDocumentFromDirectTemplateOptions = {
  directRecipientName?: string;
  directRecipientEmail: string;
  directTemplateToken: string;
  directTemplateExternalId?: string;
  signedFieldValues: TSignFieldWithTokenMutationSchema[];
  templateUpdatedAt: Date;
  requestMetadata: ApiRequestMetadata;
  user?: {
    id: number;
    name?: string;
    email: string;
  };
  nextSigner?: {
    email: string;
    name: string;
  };
};

type DirectRecipientFieldArgs = {
  templateField: Field;
  customText: string | undefined;
  derivedRecipientActionAuth: Awaited<ReturnType<typeof validateFieldAuth>>;
  signature: { signatureImageAsBase64?: string; typedSignature?: string } | null;
  /** A FILE_UPLOAD claim that still has to go through `finalizeFieldFileUpload`. */
  pendingFileUpload?: TFieldFileUploadValue;
};

/**
 * Parses a submitted FILE_UPLOAD value and checks that its tmp key was minted
 * for THIS template field (`presignDirectTemplateFieldFileUpload` scopes keys
 * to `<templateEnvelopeId>/<templateFieldId>`), so a submission can never
 * reference another field's, envelope's or visitor's object.
 */
const parseDirectTemplateFileUpload = ({
  value,
  templateField,
  internalVersion,
}: {
  value: string;
  templateField: Field;
  internalVersion: number;
}): TFieldFileUploadValue => {
  // FILE_UPLOAD is only placeable in the V2 editor and the presign route only
  // serves V2 templates, so a V1 value can't have come from a real upload.
  if (internalVersion !== 2) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'File uploads are only supported on version 2 templates',
    });
  }

  const upload = parseFileUploadCustomText(value);

  if (!upload) {
    throw new AppError(AppErrorCode.INVALID_BODY, {
      message: 'Invalid file upload value',
    });
  }

  if (
    !isFieldFileUploadTmpKeyOwnedBy({
      key: upload.key,
      envelopeId: templateField.envelopeId,
      fieldId: templateField.id,
    })
  ) {
    throw new AppError(AppErrorCode.INVALID_BODY, {
      message: 'Uploaded file does not belong to this field',
    });
  }

  return upload;
};

type CreatedDirectRecipientField = {
  field: Field & { signature?: Signature | null };
  derivedRecipientActionAuth?: TRecipientActionAuthTypes;
};

/**
 * Direct-template submission is a single unauthenticated request: nothing is
 * persisted yet. Rather than re-deriving visibility with a hand-rolled
 * predicate, this projects what each of the direct recipient's OWN fields'
 * `customText` will be once this submission is written, and hands that to the
 * SAME shared graph resolution (`isFieldVisible`/`resolveFieldConditionState`)
 * every other write path uses — so it can never drift out of sync with how a
 * checkbox's value is actually encoded (a JSON array of selected option
 * INDICES for V2 — the native app editor's completion dialog sends
 * `field.customText` unchanged, which is already exactly that encoding, not a
 * V1-style array of option value strings). Scoped to same-recipient
 * conditions (the common "check this box to reveal this field of mine"
 * case): a condition whose controller belongs to a DIFFERENT, non-direct
 * recipient can't have been decided by this same submission, so the
 * projection simply won't find that controller among these fields and shared
 * resolution correctly (and safely) treats it as invalid/not-visible.
 */
const projectDirectRecipientFields = (
  directRecipientTemplateFields: Field[],
  signedFieldValues: TSignFieldWithTokenMutationSchema[],
): FieldForConditionEvaluation[] =>
  directRecipientTemplateFields.map((field) => ({
    id: field.id,
    type: field.type,
    fieldMeta: field.fieldMeta,
    customText: signedFieldValues.find((value) => value.fieldId === field.id)?.value ?? '',
  }));

export const ZCreateDocumentFromDirectTemplateResponseSchema = z.object({
  token: z.string(),
  envelopeId: z.string(),
  documentId: z.number(),
  recipientId: z.number(),
});

export type TCreateDocumentFromDirectTemplateResponse = z.infer<typeof ZCreateDocumentFromDirectTemplateResponseSchema>;

export const createDocumentFromDirectTemplate = async ({
  directRecipientName: initialDirectRecipientName,
  directRecipientEmail,
  directTemplateToken,
  directTemplateExternalId,
  signedFieldValues,
  templateUpdatedAt,
  nextSigner,
  requestMetadata,
  user,
}: CreateDocumentFromDirectTemplateOptions): Promise<TCreateDocumentFromDirectTemplateResponse> => {
  const directTemplateEnvelope = await prisma.envelope.findFirst({
    where: {
      directLink: {
        token: directTemplateToken,
      },
    },
    include: {
      recipients: {
        include: {
          fields: true,
        },
      },
      directLink: true,
      envelopeItems: {
        include: {
          documentData: true,
        },
      },
      documentMeta: true,
      user: {
        select: {
          id: true,
          email: true,
          name: true,
        },
      },
    },
  });

  if (!directTemplateEnvelope?.directLink?.enabled) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, { message: 'Invalid or missing template' });
  }

  if (
    nextSigner &&
    (!directTemplateEnvelope.documentMeta?.allowDictateNextSigner ||
      directTemplateEnvelope.documentMeta?.signingOrder !== DocumentSigningOrder.SEQUENTIAL)
  ) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'You need to enable allowDictateNextSigner and sequential signing to dictate the next signer',
    });
  }

  const directTemplateEnvelopeLegacyId = mapSecondaryIdToTemplateId(directTemplateEnvelope.secondaryId);

  if (directTemplateEnvelope.envelopeItems.length < 1) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'Invalid number of envelope items',
    });
  }

  const settings = await getTeamSettings({
    userId: directTemplateEnvelope.userId,
    teamId: directTemplateEnvelope.teamId,
  });

  const { recipients, directLink } = directTemplateEnvelope;

  const directTemplateRecipient = recipients.find((recipient) => recipient.id === directLink.directTemplateRecipientId);

  if (!directTemplateRecipient || directTemplateRecipient.role === RecipientRole.CC) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'Invalid or missing direct recipient',
    });
  }

  if (directTemplateEnvelope.updatedAt.getTime() !== templateUpdatedAt.getTime()) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, { message: 'Template no longer matches' });
  }

  // DEV-21702: the gate below reads the template's global access auth only; a
  // text code set on the direct recipient itself is refused here.
  if (
    isTextCodeRequired({ documentAuthOptions: directTemplateEnvelope.authOptions, recipient: directTemplateRecipient })
  ) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, {
      message: 'A text code cannot be required on a direct link: there is no stored phone to text.',
    });
  }

  const { derivedRecipientAccessAuth, documentAuthOption: templateAuthOptions } = extractDocumentAuthMethods({
    documentAuth: directTemplateEnvelope.authOptions,
  });

  let directRecipientName = user?.name || initialDirectRecipientName;

  // Ensure typesafety when we add more options.
  const isAccessAuthValid = match(derivedRecipientAccessAuth.at(0))
    .with(DocumentAccessAuth.ACCOUNT, () => isSameEmail(user?.email, directRecipientEmail))
    .with(DocumentAccessAuth.TWO_FACTOR_AUTH, () => false) // Not supported for direct templates
    .with(DocumentAuth.SMS_CODE, () => false) // DEV-21702: direct templates have no stored phone
    .with(undefined, () => true)
    .exhaustive();

  // DEV-23388: the direct recipient's own account requirement, which the gate above does not read.
  const isAccountValid =
    isSameEmail(user?.email, directRecipientEmail) ||
    !isDirectLinkAccountRequired({
      documentAuth: directTemplateEnvelope.authOptions,
      recipientAuth: directTemplateRecipient.authOptions,
    });

  if (!isAccessAuthValid || !isAccountValid) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, { message: 'You must be logged in' });
  }

  const directTemplateRecipientAuthOptions = ZRecipientAuthOptionsSchema.parse(directTemplateRecipient.authOptions);

  const nonDirectTemplateRecipients = directTemplateEnvelope.recipients.filter(
    (recipient) => recipient.id !== directTemplateRecipient.id,
  );
  const derivedDocumentMeta = extractDerivedDocumentMeta(settings, directTemplateEnvelope.documentMeta);

  // What each of the direct recipient's own fields' `customText` will be once
  // this submission is persisted — the reference graph both checks below
  // resolve visibility against, via the SAME shared logic every other write
  // path uses (see `projectDirectRecipientFields`'s doc comment).
  const projectedRecipientFields = projectDirectRecipientFields(directTemplateRecipient.fields, signedFieldValues);

  // Conditional visibility is a V2-only feature — every authoring write path
  // (`update-envelope-fields.ts`, `resolveBulkFieldConditions`) rejects a
  // `condition` on a V1 field, so a V1 template should never legitimately
  // carry one. Still, this exemption must not be evaluated at all for V1: if
  // a legacy/bypassed row somehow retains `condition` metadata, treating it
  // as hidden-and-exempt here would silently waive a genuinely required V1
  // field's validation, which V1 signing has never known how to do.
  const directTemplateSupportsConditions = directTemplateEnvelope.internalVersion === 2;

  // Associate, validate and map to a query every direct template recipient field with the provided fields.
  // Only process fields that are either required or have been signed by the user
  const fieldsToProcess = directTemplateRecipient.fields.filter((templateField) => {
    const signedFieldValue = signedFieldValues.find((value) => value.fieldId === templateField.id);

    // Custom logic for V2 to include all fields, since v1 excludes read only
    // and prefilled fields.
    if (directTemplateEnvelope.internalVersion === 2) {
      return true;
    }

    // Include if it's required or has a signed value
    return isRequiredField(templateField) || signedFieldValue !== undefined;
  });

  const fieldsToCopy = nonDirectTemplateRecipients.flatMap((recipient) => recipient.fields);

  for (const field of [...fieldsToProcess, ...fieldsToCopy]) {
    assertFieldTypeSupportedByEnvelope(field.type, directTemplateEnvelope.internalVersion);
  }

  const createDirectRecipientFieldArgs = await Promise.all(
    fieldsToProcess.map(async (templateField): Promise<DirectRecipientFieldArgs> => {
      const signedFieldValue = signedFieldValues.find((value) => value.fieldId === templateField.id);

      if (
        isRequiredField(templateField) &&
        !signedFieldValue &&
        (!directTemplateSupportsConditions || isFieldVisible(templateField, projectedRecipientFields))
      ) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: 'Invalid, missing or changed fields',
        });
      }

      // A hidden field's submitted value must never be persisted, regardless
      // of what the client sent — the native V2 completion dialog submits an
      // entry for EVERY one of the recipient's fields, including ones
      // currently hidden by an unmet condition, but a raw API caller could
      // also submit a value for a field it was never supposed to be able to
      // fill in. Treat it exactly like "nothing was submitted": empty
      // customText, not inserted, no signature, and no field-level auth
      // validation (nothing is being authorized for a field that isn't being
      // inserted). V1 has no visibility concept, so this never short-circuits
      // there — see `directTemplateSupportsConditions`'s doc comment above.
      if (directTemplateSupportsConditions && !isFieldVisible(templateField, projectedRecipientFields)) {
        return {
          templateField,
          customText: '',
          derivedRecipientActionAuth: undefined,
          signature: null,
        };
      }

      if (templateField.type === FieldType.NAME && directRecipientName === undefined) {
        directRecipientName = signedFieldValue?.value;
      }

      const derivedRecipientActionAuth = await validateFieldAuth({
        documentAuthOptions: directTemplateEnvelope.authOptions,
        recipient: {
          id: directTemplateRecipient.id,
          token: directTemplateRecipient.token,
          authOptions: directTemplateRecipient.authOptions,
          email: directRecipientEmail,
          envelopeId: directTemplateEnvelope.id,
        },
        field: templateField,
        userId: user?.id,
        authOptions: signedFieldValue?.authOptions,
      });

      if (!signedFieldValue) {
        return {
          templateField,
          customText: '',
          derivedRecipientActionAuth,
          signature: null,
        };
      }

      const { value, isBase64 } = signedFieldValue;

      // A FILE_UPLOAD value is the client's claim about a tmp object it PUT via
      // `presignDirectTemplateFieldFileUpload`; it is never persisted as-is.
      // Only the key's ownership is checked here (pure, no I/O). The object
      // itself is verified and copied to an immutable key by
      // `finalizeFieldFileUpload` just before the transaction below.
      if (templateField.type === FieldType.FILE_UPLOAD && value) {
        const pendingFileUpload = parseDirectTemplateFileUpload({
          value,
          templateField,
          internalVersion: directTemplateEnvelope.internalVersion,
        });

        return {
          templateField,
          customText: '',
          derivedRecipientActionAuth,
          signature: null,
          pendingFileUpload,
        };
      }

      const isSignatureField =
        templateField.type === FieldType.SIGNATURE || templateField.type === FieldType.FREE_SIGNATURE;

      let customText = !isSignatureField ? value : '';

      const signatureImageAsBase64 = isSignatureField && isBase64 ? value : undefined;
      const typedSignature = isSignatureField && !isBase64 ? value : undefined;

      if (templateField.type === FieldType.DATE) {
        customText = DateTime.now().setZone(derivedDocumentMeta.timezone).toFormat(derivedDocumentMeta.dateFormat);
      }

      if (isSignatureField && !signatureImageAsBase64 && !typedSignature) {
        // Visibility was already handled above — reaching here means this
        // signature field IS visible (or V1), so a missing signature is a
        // genuine error.
        throw new Error('Signature field must have a signature');
      }

      return {
        templateField,
        customText,
        derivedRecipientActionAuth,
        signature: isSignatureField
          ? {
              signatureImageAsBase64,
              typedSignature,
            }
          : null,
      };
    }),
  );

  const directTemplateNonSignatureFields = createDirectRecipientFieldArgs.filter(({ signature }) => signature === null);

  const directTemplateSignatureFields = createDirectRecipientFieldArgs.filter(({ signature }) => signature !== null);

  const initialRequestTime = new Date();

  // Generated here, not inside the transaction, so FILE_UPLOAD finals can be
  // keyed under the new envelope before it exists.
  const newEnvelopeId = prefixedId('envelope');

  // Final keys written by `finalizeFieldFileUpload`. S3 writes don't roll back
  // with the transaction, so any failure from here on deletes them.
  const finalizedFileUploadKeys: string[] = [];

  const deleteFinalizedFileUploads = async (err: unknown): Promise<never> => {
    await Promise.all(finalizedFileUploadKeys.map(async (key) => deleteS3File(key).catch(() => undefined)));

    throw err;
  };

  // Finalize every FILE_UPLOAD value BEFORE the transaction: each call is
  // several sequential S3 round-trips (HEAD, a copy of up to 15MB, HEAD,
  // ranged GET, DELETE), which must not run while the transaction holds DB
  // locks or eat into its timeout. The transaction then only writes the
  // resulting customText. Sequential, not in parallel, so every finalized key
  // is recorded before anything else can fail. The final key is
  // `<newEnvelopeId>/<templateFieldId>/…`: the new field's id doesn't exist
  // yet, and the fieldId segment is naming only (downloads read the key stored
  // in customText).
  try {
    for (const [index, fieldArgs] of directTemplateNonSignatureFields.entries()) {
      const { pendingFileUpload, templateField } = fieldArgs;

      if (!pendingFileUpload) {
        continue;
      }

      const customText = await finalizeFieldFileUpload({
        tmpKey: pendingFileUpload.key,
        fileName: pendingFileUpload.fileName,
        envelopeId: newEnvelopeId,
        fieldId: templateField.id,
        claimedSize: pendingFileUpload.size,
        claimedMimeType: pendingFileUpload.mimeType,
      });

      const finalizedUpload = parseFileUploadCustomText(customText);

      if (finalizedUpload) {
        finalizedFileUploadKeys.push(finalizedUpload.key);
      }

      directTemplateNonSignatureFields[index] = { ...fieldArgs, customText, pendingFileUpload: undefined };
    }
  } catch (err) {
    await deleteFinalizedFileUploads(err);
  }

  // Key = original envelope item ID
  // Value = duplicated envelope item ID.
  const oldEnvelopeItemToNewEnvelopeItemIdMap: Record<string, string> = {};

  // Duplicate the envelope item data. Runs after finalization so a rejected
  // upload doesn't leave orphaned documentData/documentMeta rows behind; a
  // failure here still deletes the finalized copies.
  const envelopeItemsToCreate = await Promise.all(
    directTemplateEnvelope.envelopeItems.map(async (item, i) => {
      const buffer = await getFileServerSide(item.documentData);

      const titleToUse = item.title || directTemplateEnvelope.title;

      const { documentData: newDocumentData } = await putPdfFileServerSide({
        name: titleToUse,
        type: 'application/pdf',
        arrayBuffer: async () => Promise.resolve(buffer),
      });

      const newEnvelopeItemId = prefixedId('envelope_item');

      oldEnvelopeItemToNewEnvelopeItemIdMap[item.id] = newEnvelopeItemId;

      return {
        id: newEnvelopeItemId,
        title: titleToUse.endsWith('.pdf') ? titleToUse.slice(0, -4) : titleToUse,
        documentDataId: newDocumentData.id,
        order: item.order !== undefined ? item.order : i + 1,
      };
    }),
  ).catch(deleteFinalizedFileUploads);

  const documentMeta = await prisma.documentMeta
    .create({
      data: derivedDocumentMeta,
    })
    .catch(deleteFinalizedFileUploads);

  const incrementedDocumentId = await incrementDocumentId().catch(deleteFinalizedFileUploads);

  const transaction = prisma.$transaction(
    async (tx) => {
      // Create the envelope and non direct template recipients.
      const createdEnvelope = await tx.envelope.create({
        data: {
          id: newEnvelopeId,
          secondaryId: incrementedDocumentId.formattedDocumentId,
          type: EnvelopeType.DOCUMENT,
          internalVersion: directTemplateEnvelope.internalVersion,
          qrToken: prefixedId('qr'),
          source: DocumentSource.TEMPLATE_DIRECT_LINK,
          templateId: directTemplateEnvelopeLegacyId,
          userId: directTemplateEnvelope.userId,
          teamId: directTemplateEnvelope.teamId,
          title: directTemplateEnvelope.title,
          createdAt: initialRequestTime,
          status: DocumentStatus.PENDING,
          externalId: directTemplateExternalId,
          visibility: settings.documentVisibility,
          envelopeItems: {
            createMany: {
              data: envelopeItemsToCreate,
            },
          },
          authOptions: createDocumentAuthOptions({
            globalAccessAuth: templateAuthOptions.globalAccessAuth,
            globalActionAuth: templateAuthOptions.globalActionAuth,
          }),
          recipients: {
            createMany: {
              data: nonDirectTemplateRecipients.map((recipient) => {
                const authOptions = ZRecipientAuthOptionsSchema.parse(recipient?.authOptions);

                return {
                  email: recipient.email,
                  name: recipient.name,
                  role: recipient.role,
                  authOptions: createRecipientAuthOptions({
                    accessAuth: authOptions.accessAuth,
                    actionAuth: authOptions.actionAuth,
                  }),
                  sendStatus: recipient.role === RecipientRole.CC ? SendStatus.SENT : SendStatus.NOT_SENT,
                  signingStatus: recipient.role === RecipientRole.CC ? SigningStatus.SIGNED : SigningStatus.NOT_SIGNED,
                  signingOrder: recipient.signingOrder,
                  token: nanoid(),
                };
              }),
            },
          },
          documentMetaId: documentMeta.id,
        },
        include: {
          recipients: true,
          team: {
            select: {
              url: true,
            },
          },
          envelopeItems: {
            select: {
              id: true,
            },
          },
        },
      });

      let nonDirectRecipientFieldsToCreate: {
        oldFieldId: number;
        payload: Omit<Field, 'id' | 'secondaryId' | 'templateId'>;
      }[] = [];

      Object.values(nonDirectTemplateRecipients).forEach((templateRecipient) => {
        const recipient = createdEnvelope.recipients.find((recipient) => recipient.email === templateRecipient.email);

        if (!recipient) {
          throw new Error('Recipient not found.');
        }

        nonDirectRecipientFieldsToCreate = nonDirectRecipientFieldsToCreate.concat(
          templateRecipient.fields.map((field) => ({
            oldFieldId: field.id,
            payload: {
              envelopeId: createdEnvelope.id,
              envelopeItemId: oldEnvelopeItemToNewEnvelopeItemIdMap[field.envelopeItemId],
              recipientId: recipient.id,
              type: field.type,
              page: field.page,
              positionX: field.positionX,
              positionY: field.positionY,
              width: field.width,
              height: field.height,
              customText: '',
              inserted: false,
              fieldMeta: field.fieldMeta,
            },
          })),
        );
      });

      // Individual creates (rather than createMany, and rather than nesting fields
      // under the direct recipient's own `create`) across ALL three sub-groups below
      // so every new field's real id can be recovered and correlated back to its
      // source template field id — needed to remap any `fieldMeta.condition.fieldId`
      // reference, including ones that cross between a non-direct recipient and the
      // direct recipient.
      const oldFieldIdToNewFieldId: Record<number, number> = {};
      const allNewFields: Field[] = [];

      await Promise.all(
        nonDirectRecipientFieldsToCreate.map(async ({ oldFieldId, payload }) => {
          // Copy the stored metadata through unvalidated, same as the direct-
          // recipient field creation below (`templateField.fieldMeta || Prisma.JsonNull`)
          // — a non-direct recipient's field isn't being changed by this
          // submission, so `ZFieldMetaSchema.parse` throwing on legacy/obsolete
          // metadata would block creating a document from a template over
          // metadata this write path never touches.
          const newField = await tx.field.create({
            data: {
              ...payload,
              fieldMeta: payload.fieldMeta || Prisma.JsonNull,
            },
          });

          oldFieldIdToNewFieldId[oldFieldId] = newField.id;
          allNewFields.push(newField);
        }),
      );

      // Create the direct recipient (fields created separately below).
      const createdDirectRecipient = await tx.recipient.create({
        data: {
          envelopeId: createdEnvelope.id,
          email: directRecipientEmail,
          name: directRecipientName,
          authOptions: createRecipientAuthOptions({
            accessAuth: directTemplateRecipientAuthOptions.accessAuth,
            actionAuth: directTemplateRecipientAuthOptions.actionAuth,
          }),
          role: directTemplateRecipient.role,
          token: nanoid(),
          signingStatus: SigningStatus.SIGNED,
          sendStatus: SendStatus.SENT,
          signedAt: initialRequestTime,
          signingOrder: directTemplateRecipient.signingOrder,
        },
      });

      // Create the direct recipient's non-signature fields.
      const createdDirectRecipientNonSignatureFields = await Promise.all(
        directTemplateNonSignatureFields.map(async ({ templateField, customText }) => {
          let inserted = true;

          // Custom logic for V2 to only insert if values exist.
          if (directTemplateEnvelope.internalVersion === 2) {
            inserted = customText !== '';
          }

          const newField = await tx.field.create({
            data: {
              envelopeId: createdEnvelope.id,
              envelopeItemId: oldEnvelopeItemToNewEnvelopeItemIdMap[templateField.envelopeItemId],
              recipientId: createdDirectRecipient.id,
              type: templateField.type,
              page: templateField.page,
              positionX: templateField.positionX,
              positionY: templateField.positionY,
              width: templateField.width,
              height: templateField.height,
              customText: customText ?? '',
              inserted,
              fieldMeta: templateField.fieldMeta || Prisma.JsonNull,
            },
          });

          oldFieldIdToNewFieldId[templateField.id] = newField.id;
          allNewFields.push(newField);

          return newField;
        }),
      );

      // Create any direct recipient signature fields.
      // Note: It's done like this because we can't nest things in createMany.
      const createdDirectRecipientSignatureFields: CreatedDirectRecipientField[] = await Promise.all(
        directTemplateSignatureFields.map(async ({ templateField, signature, derivedRecipientActionAuth }) => {
          if (!signature) {
            throw new Error('Not possible.');
          }

          const field = await tx.field.create({
            data: {
              envelopeId: createdEnvelope.id,
              envelopeItemId: oldEnvelopeItemToNewEnvelopeItemIdMap[templateField.envelopeItemId],
              recipientId: createdDirectRecipient.id,
              type: templateField.type,
              page: templateField.page,
              positionX: templateField.positionX,
              positionY: templateField.positionY,
              width: templateField.width,
              height: templateField.height,
              customText: '',
              inserted: true,
              fieldMeta: templateField.fieldMeta || Prisma.JsonNull,
              signature: {
                create: {
                  recipientId: createdDirectRecipient.id,
                  signatureImageAsBase64: signature.signatureImageAsBase64,
                  typedSignature: signature.typedSignature,
                },
              },
            },
            include: {
              signature: true,
            },
          });

          oldFieldIdToNewFieldId[templateField.id] = field.id;
          allNewFields.push(field);

          return {
            field,
            derivedRecipientActionAuth,
          };
        }),
      );

      await remapFieldConditionReferences({ tx, newFields: allNewFields, oldFieldIdToNewFieldId });

      // The direct recipient is marked SIGNED immediately (this whole request IS
      // their completion). A malformed/dangling/cyclic condition graph must not let
      // document creation silently succeed — re-fetch post-remap and assert.
      const allNewFieldsAfterRemap = await tx.field.findMany({ where: { envelopeId: createdEnvelope.id } });

      const directRecipientFieldsAfterRemap = allNewFieldsAfterRemap.filter(
        (field) => field.recipientId === createdDirectRecipient.id,
      );

      const directRecipientConditionedFields = directRecipientFieldsAfterRemap.filter(
        (field) => extractFieldCondition(field.fieldMeta).present,
      );

      assertValidFieldConditionGraph(directRecipientConditionedFields, allNewFieldsAfterRemap);

      // Final, authoritative check against what was ACTUALLY persisted (not just
      // the pre-submission projection above) before this recipient is treated as
      // complete — the same defense-in-depth `complete-document-with-token.ts`
      // does under its own lock. A required field that's visible per the real
      // stored data and still wasn't inserted must block, even if some earlier
      // check had a gap. V1 uses the plain (non-visibility-aware) check, same as
      // `directTemplateSupportsConditions` everywhere else in this function.
      const hasUnsignedRequiredField = directTemplateSupportsConditions
        ? fieldsContainUnsignedRequiredVisibleField(directRecipientFieldsAfterRemap, allNewFieldsAfterRemap)
        : fieldsContainUnsignedRequiredField(directRecipientFieldsAfterRemap);

      if (hasUnsignedRequiredField) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: 'Invalid, missing or changed fields',
        });
      }

      const createdDirectRecipientFields: CreatedDirectRecipientField[] = [
        ...createdDirectRecipientNonSignatureFields.map((field) => ({
          field,
          derivedRecipientActionAuth: undefined,
        })),
        ...createdDirectRecipientSignatureFields,
      ];

      /**
       * Create the following audit logs.
       * - DOCUMENT_CREATED
       * - DOCUMENT_FIELD_INSERTED
       * - DOCUMENT_RECIPIENT_COMPLETED
       */
      const auditLogsToCreate: CreateDocumentAuditLogDataResponse[] = [
        createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_CREATED,
          envelopeId: createdEnvelope.id,
          user: {
            id: user?.id,
            name: user?.name,
            email: directRecipientEmail,
          },
          metadata: requestMetadata,
          data: {
            title: createdEnvelope.title,
            source: {
              type: DocumentSource.TEMPLATE_DIRECT_LINK,
              templateId: directTemplateEnvelopeLegacyId,
              directRecipientEmail,
            },
          },
        }),
        createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_OPENED,
          envelopeId: createdEnvelope.id,
          user: {
            id: user?.id,
            name: user?.name,
            email: directRecipientEmail,
          },
          metadata: requestMetadata,
          data: {
            recipientEmail: createdDirectRecipient.email,
            recipientId: createdDirectRecipient.id,
            recipientName: createdDirectRecipient.name,
            recipientRole: createdDirectRecipient.role,
            accessAuth: derivedRecipientAccessAuth || undefined,
          },
        }),
        ...createdDirectRecipientFields
          .filter(({ field }) => field.inserted === true)
          .map(({ field, derivedRecipientActionAuth }) =>
            createDocumentAuditLogData({
              type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_FIELD_INSERTED,
              envelopeId: createdEnvelope.id,
              user: {
                id: user?.id,
                name: user?.name,
                email: directRecipientEmail,
              },
              metadata: requestMetadata,
              data: {
                recipientEmail: createdDirectRecipient.email,
                recipientId: createdDirectRecipient.id,
                recipientName: createdDirectRecipient.name,
                recipientRole: createdDirectRecipient.role,
                fieldId: field.secondaryId,
                field: match(field.type)
                  .with(FieldType.SIGNATURE, FieldType.FREE_SIGNATURE, (type) => ({
                    type,
                    data: field.signature?.signatureImageAsBase64 || field.signature?.typedSignature || '',
                  }))
                  .with(
                    FieldType.DATE,
                    FieldType.EMAIL,
                    FieldType.INITIALS,
                    FieldType.NAME,
                    FieldType.TEXT,
                    FieldType.NUMBER,
                    FieldType.CHECKBOX,
                    FieldType.DROPDOWN,
                    FieldType.RADIO,
                    FieldType.FILE_UPLOAD,
                    (type) => ({
                      type,
                      data: field.customText,
                    }),
                  )
                  .exhaustive(),
                fieldSecurity: derivedRecipientActionAuth
                  ? {
                      type: derivedRecipientActionAuth,
                    }
                  : undefined,
              },
            }),
          ),
        createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_RECIPIENT_COMPLETED,
          envelopeId: createdEnvelope.id,
          user: {
            id: user?.id,
            name: user?.name,
            email: directRecipientEmail,
          },
          metadata: requestMetadata,
          data: {
            recipientEmail: createdDirectRecipient.email,
            recipientId: createdDirectRecipient.id,
            recipientName: createdDirectRecipient.name,
            recipientRole: createdDirectRecipient.role,
            actionAuth: createdDirectRecipient.authOptions?.actionAuth ?? [],
          },
        }),
      ];

      if (nextSigner) {
        const pendingRecipients = await tx.recipient.findMany({
          select: {
            id: true,
            signingOrder: true,
            name: true,
            email: true,
            role: true,
          },
          where: {
            envelopeId: createdEnvelope.id,
            signingStatus: {
              not: SigningStatus.SIGNED,
            },
            role: {
              not: RecipientRole.CC,
            },
          },
          // Composite sort so our next recipient is always the one with the lowest signing order or id
          // if there is a tie.
          orderBy: [{ signingOrder: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        });

        const nextRecipient = pendingRecipients[0];

        if (nextRecipient) {
          auditLogsToCreate.push(
            createDocumentAuditLogData({
              type: DOCUMENT_AUDIT_LOG_TYPE.RECIPIENT_UPDATED,
              envelopeId: createdEnvelope.id,
              user: {
                name: user?.name || directRecipientName || '',
                email: user?.email || directRecipientEmail,
              },
              metadata: requestMetadata,
              data: {
                recipientEmail: nextRecipient.email,
                recipientName: nextRecipient.name,
                recipientId: nextRecipient.id,
                recipientRole: nextRecipient.role,
                changes: [
                  {
                    type: RECIPIENT_DIFF_TYPE.NAME,
                    from: nextRecipient.name,
                    to: nextSigner.name,
                  },
                  {
                    type: RECIPIENT_DIFF_TYPE.EMAIL,
                    from: nextRecipient.email,
                    to: nextSigner.email,
                  },
                ],
              },
            }),
          );

          await tx.recipient.update({
            where: { id: nextRecipient.id },
            data: {
              sendStatus: SendStatus.SENT,
              sentAt: new Date(),
              ...(nextSigner && documentMeta?.allowDictateNextSigner
                ? {
                    name: nextSigner.name,
                    email: nextSigner.email,
                  }
                : {}),
            },
          });
        }
      }

      await tx.documentAuditLog.createMany({
        data: auditLogsToCreate,
      });

      const templateAttachments = await tx.envelopeAttachment.findMany({
        where: {
          envelopeId: directTemplateEnvelope.id,
        },
      });

      if (templateAttachments.length > 0) {
        await tx.envelopeAttachment.createMany({
          data: templateAttachments.map((attachment) => ({
            envelopeId: createdEnvelope.id,
            type: attachment.type,
            label: attachment.label,
            data: attachment.data,
          })),
        });
      }

      return {
        createdEnvelope,
        token: createdDirectRecipient.token,
        recipientId: createdDirectRecipient.id,
      };
    },
    // Per-field creates + condition remap; see set-fields-for-document.ts.
    { maxWait: 10_000, timeout: 30_000 },
  );

  const { createdEnvelope, recipientId, token } = await transaction.catch(deleteFinalizedFileUploads);

  const emailSettings = extractDerivedDocumentEmailSettings(documentMeta);

  if (emailSettings.ownerDocumentCreated) {
    await jobs.triggerJob({
      name: 'send.document.created.from.direct.template.email',
      payload: {
        envelopeId: createdEnvelope.id,
        recipientId,
      },
    });
  }

  // This handles sending emails and sealing the document if required.
  //
  // DEV-4789: deliberately NOT wrapped in a try/catch. A failed send (for
  // example the fail-closed credits path in `meterDocumentSend`) must surface
  // to the caller instead of silently reporting success while no document was
  // ever sent. The created document remains, so a retry replays the same
  // idempotent credits reservation and can complete the send.
  await sendDocument({
    id: {
      type: 'envelopeId',
      id: createdEnvelope.id,
    },
    userId: createdEnvelope.userId,
    teamId: createdEnvelope.teamId,
    requestMetadata,
  });

  try {
    // Refetch envelope so we get the final data.
    const refetchedEnvelope = await prisma.envelope.findFirstOrThrow({
      where: {
        id: createdEnvelope.id,
      },
      include: {
        documentMeta: true,
        recipients: true,
      },
    });

    await triggerWebhook({
      event: WebhookTriggerEvents.DOCUMENT_SIGNED,
      data: ZWebhookDocumentSchema.parse(mapEnvelopeToWebhookDocumentPayload(refetchedEnvelope)),
      userId: refetchedEnvelope.userId,
      teamId: refetchedEnvelope.teamId ?? undefined,
    });
  } catch (err) {
    console.error('[CREATE_DOCUMENT_FROM_DIRECT_TEMPLATE]:', err);

    // The document has been created and sent by this point; a refetch or
    // webhook failure is a post-send side effect and shouldn't fail the
    // whole request.
  }

  return {
    token,
    envelopeId: createdEnvelope.id,
    documentId: incrementedDocumentId.documentId,
    recipientId,
  };
};
