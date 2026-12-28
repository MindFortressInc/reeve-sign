import { isRecipientAwaitingCompletion } from '@documenso/lib/utils/recipient-awaiting-completion';
import { FieldType, ReadStatus, RecipientRole, SigningStatus } from '@prisma/client';
import { describe, expect, it } from 'vitest';

const RECIPIENT_ID = 1;

const recipient = {
  id: RECIPIENT_ID,
  role: RecipientRole.SIGNER,
  readStatus: ReadStatus.OPENED,
  signingStatus: SigningStatus.NOT_SIGNED,
};

const field = (id: number, type: FieldType, inserted: boolean, recipientId = RECIPIENT_ID) => ({
  id,
  type,
  inserted,
  recipientId,
  customText: '',
  fieldMeta: null,
});

const filledFields = [field(1, FieldType.SIGNATURE, true), field(2, FieldType.DATE, true)];

describe('isRecipientAwaitingCompletion (DEV-22603)', () => {
  it('is true when every required field is filled and the signer has not finished', () => {
    expect(isRecipientAwaitingCompletion({ recipient, envelopeFields: filledFields, internalVersion: 1 })).toBe(true);
  });

  it('is false while a required field is still empty', () => {
    const envelopeFields = [...filledFields, field(3, FieldType.SIGNATURE, false)];

    expect(isRecipientAwaitingCompletion({ recipient, envelopeFields, internalVersion: 1 })).toBe(false);
  });

  it('is false when the recipient has only opened a document with nothing to fill in', () => {
    expect(isRecipientAwaitingCompletion({ recipient, envelopeFields: [], internalVersion: 1 })).toBe(false);
  });

  it.each([SigningStatus.SIGNED, SigningStatus.REJECTED])('is false once the recipient is %s', (signingStatus) => {
    expect(
      isRecipientAwaitingCompletion({
        recipient: { ...recipient, signingStatus },
        envelopeFields: filledFields,
        internalVersion: 1,
      }),
    ).toBe(false);
  });

  it('is false for a recipient who never opened the document', () => {
    expect(
      isRecipientAwaitingCompletion({
        recipient: { ...recipient, readStatus: ReadStatus.NOT_OPENED },
        envelopeFields: filledFields,
        internalVersion: 1,
      }),
    ).toBe(false);
  });

  it.each([RecipientRole.VIEWER, RecipientRole.CC, RecipientRole.ASSISTANT])('is false for a %s', (role) => {
    expect(
      isRecipientAwaitingCompletion({
        recipient: { ...recipient, role },
        envelopeFields: filledFields,
        internalVersion: 1,
      }),
    ).toBe(false);
  });

  it("ignores another recipient's empty fields", () => {
    const envelopeFields = [...filledFields, field(3, FieldType.SIGNATURE, false, 2)];

    expect(isRecipientAwaitingCompletion({ recipient, envelopeFields, internalVersion: 1 })).toBe(true);
  });

  it('needs the dates on V1, but not on V2, which writes them at completion', () => {
    const envelopeFields = [field(1, FieldType.SIGNATURE, true), field(2, FieldType.DATE, false)];

    expect(isRecipientAwaitingCompletion({ recipient, envelopeFields, internalVersion: 1 })).toBe(false);
    expect(isRecipientAwaitingCompletion({ recipient, envelopeFields, internalVersion: 2 })).toBe(true);
  });

  it('is false on V2 when the only field is a date, since the signer has filled in nothing', () => {
    expect(
      isRecipientAwaitingCompletion({
        recipient,
        envelopeFields: [field(1, FieldType.DATE, false)],
        internalVersion: 2,
      }),
    ).toBe(false);
  });
});
