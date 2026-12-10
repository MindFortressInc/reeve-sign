import { RecipientSchema } from '@documenso/prisma/generated/zod/modelSchema/RecipientSchema';
import { TeamSchema } from '@documenso/prisma/generated/zod/modelSchema/TeamSchema';
import { UserSchema } from '@documenso/prisma/generated/zod/modelSchema/UserSchema';
import { RecipientDeliveryChannel } from '@prisma/client';
import { z } from 'zod';

import { zEmail } from '../utils/zod';
import { ZFieldSchema } from './field';

/**
 * The full recipient response schema.
 *
 * Mainly used for returning a single recipient from the API.
 */
export const ZRecipientSchema = RecipientSchema.pick({
  envelopeId: true,
  role: true,
  readStatus: true,
  signingStatus: true,
  sendStatus: true,
  id: true,
  email: true,
  name: true,
  token: true,
  documentDeletedAt: true,
  expired: true, // deprecated Not in use. To be removed in a future migration.
  expiresAt: true,
  expirationNotifiedAt: true,
  signedAt: true,
  authOptions: true,
  signingOrder: true,
  rejectionReason: true,
}).extend({
  fields: ZFieldSchema.array(),

  // Backwards compatibility.
  documentId: z.number().nullish(),
  templateId: z.number().nullish(),
});

/**
 * A lite version of the recipient response schema without relations.
 */
export const ZRecipientLiteSchema = RecipientSchema.pick({
  envelopeId: true,
  role: true,
  readStatus: true,
  signingStatus: true,
  sendStatus: true,
  id: true,
  email: true,
  name: true,
  token: true,
  documentDeletedAt: true,
  expired: true, // !: deprecated Not in use. To be removed in a future migration.
  expiresAt: true,
  expirationNotifiedAt: true,
  signedAt: true,
  authOptions: true,
  signingOrder: true,
  rejectionReason: true,
}).extend({
  // Backwards compatibility.
  documentId: z.number().nullish(),
  templateId: z.number().nullish(),
});

/**
 * A version of the recipient response schema when returning multiple recipients at once from a single API endpoint.
 */
export const ZRecipientManySchema = RecipientSchema.pick({
  envelopeId: true,
  role: true,
  readStatus: true,
  signingStatus: true,
  sendStatus: true,
  id: true,
  email: true,
  name: true,
  token: true,
  documentDeletedAt: true,
  expired: true, // !: deprecated Not in use. To be removed in a future migration.
  expiresAt: true,
  expirationNotifiedAt: true,
  signedAt: true,
  authOptions: true,
  signingOrder: true,
  rejectionReason: true,
}).extend({
  user: UserSchema.pick({
    id: true,
    name: true,
    email: true,
  }),
  recipients: RecipientSchema.array(),
  team: TeamSchema.pick({
    id: true,
    url: true,
  }).nullable(),

  // Backwards compatibility.
  documentId: z.number().nullish(),
  templateId: z.number().nullish(),
});

export const ZEnvelopeRecipientSchema = ZRecipientSchema.omit({
  documentId: true,
  templateId: true,
});

export const ZEnvelopeRecipientLiteSchema = ZRecipientLiteSchema.omit({
  documentId: true,
  templateId: true,
});

export const ZEnvelopeRecipientManySchema = ZRecipientManySchema.omit({
  documentId: true,
  templateId: true,
});

export type TRecipientSchema = z.infer<typeof ZRecipientSchema>;
export type TRecipientLite = z.infer<typeof ZRecipientLiteSchema>;
export type TRecipientMany = z.infer<typeof ZRecipientManySchema>;
export type TEnvelopeRecipientSchema = z.infer<typeof ZEnvelopeRecipientSchema>;
export type TEnvelopeRecipientLite = z.infer<typeof ZEnvelopeRecipientLiteSchema>;
export type TEnvelopeRecipientMany = z.infer<typeof ZEnvelopeRecipientManySchema>;

export const ZRecipientEmailSchema = z.union([z.literal(''), zEmail('Invalid email').trim().toLowerCase().max(254)]);

/**
 * DEV-21702: how Reeve delivered the signing link, recorded on the recipient
 * at create so the certificate never needs a network call to say it.
 */
export const ZRecipientDeliveryChannelSchema = z
  .nativeEnum(RecipientDeliveryChannel)
  .describe('How the signing link reaches this recipient. Shown on the signing certificate.');

export const ZRecipientDeliveryDestinationSchema = z
  .string()
  .trim()
  .max(255)
  .describe('Masked destination for the certificate: "•••• 4321" for SMS, "@user (workspace)" for Slack.');

/** A masked phone: four dots, a space and the last four digits. Nothing else is accepted for SMS. */
export const MASKED_PHONE_PATTERN = /^•••• \d{4}$/;

/**
 * A Slack destination: "@handle" and an optional "(workspace)". The handle needs
 * a letter, and the whole value may hold at most 6 digits of any script, so a
 * phone number never fits.
 */
const SLACK_DESTINATION_PATTERN = /^@(?=\S*\p{L})[\p{L}\p{N}._-]{1,80}(?: \([\p{L}\p{N} .,&'_-]{1,120}\))?$/u;

const isSlackDestination = (destination: string) =>
  SLACK_DESTINATION_PATTERN.test(destination) && (destination.match(/\p{N}/gu) ?? []).length < 7;

/**
 * Why a recipient's delivery facts are invalid, or null when they are fine.
 * The fork must never hold a full phone number, so an SMS destination is
 * accepted only in its masked form, and email or link-only recipients carry none.
 */
export const getRecipientDeliveryFactsError = ({
  deliveryChannel,
  deliveryDestination,
}: {
  deliveryChannel?: RecipientDeliveryChannel | null;
  deliveryDestination?: string | null;
}): string | null => {
  const destination = deliveryDestination?.trim() || null;

  if (!destination) {
    return null;
  }

  if (deliveryChannel === RecipientDeliveryChannel.SMS) {
    return MASKED_PHONE_PATTERN.test(destination)
      ? null
      : 'deliveryDestination for SMS must be a masked phone like "•••• 4321".';
  }

  if (deliveryChannel === RecipientDeliveryChannel.SLACK) {
    return isSlackDestination(destination)
      ? null
      : 'deliveryDestination for Slack must name the Slack user, like "@jane (Acme)", not a phone number.';
  }

  return 'deliveryDestination is only accepted for SMS and Slack recipients.';
};
