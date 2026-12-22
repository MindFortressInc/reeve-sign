import type { Field, Recipient } from '@prisma/client';
import { FieldType, ReadStatus, RecipientRole, SigningStatus } from '@prisma/client';

import { isRequiredField } from './advanced-fields-helpers';
import { isFieldVisible } from './field-conditions';

type FieldForAwaitingCompletion = Pick<
  Field,
  'id' | 'type' | 'fieldMeta' | 'customText' | 'inserted' | 'recipientId'
>;

type IsRecipientAwaitingCompletionOptions = {
  recipient: Pick<Recipient, 'id' | 'role' | 'readStatus' | 'signingStatus'>;
  /**
   * Every field in the envelope. V2 conditional visibility is resolved against
   * the whole envelope, so pass them all, not only this recipient's.
   */
  envelopeFields: FieldForAwaitingCompletion[];
  internalVersion: number;
};

/**
 * DEV-22603: whether a recipient has filled in every required field but never
 * finished. Filling in fields does not sign the document: the recipient still
 * has to press Complete (or Approve) and confirm. Until then the document is
 * NOT signed, so this must never be used to treat it as signed.
 */
export const isRecipientAwaitingCompletion = ({
  recipient,
  envelopeFields,
  internalVersion,
}: IsRecipientAwaitingCompletionOptions): boolean => {
  if (recipient.role !== RecipientRole.SIGNER && recipient.role !== RecipientRole.APPROVER) {
    return false;
  }

  if (recipient.signingStatus !== SigningStatus.NOT_SIGNED || recipient.readStatus !== ReadStatus.OPENED) {
    return false;
  }

  const fieldsToFill = envelopeFields.filter((field) => {
    if (field.recipientId !== recipient.id || !isRequiredField(field)) {
      return false;
    }

    // V1 has no conditional visibility, and its dates are filled in by the signer.
    if (internalVersion !== 2) {
      return true;
    }

    // V2 only writes dates at completion, so an empty one is not the signer's to fill.
    return field.type !== FieldType.DATE && isFieldVisible(field, envelopeFields);
  });

  return fieldsToFill.length > 0 && fieldsToFill.every((field) => field.inserted);
};
