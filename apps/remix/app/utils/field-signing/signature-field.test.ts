import type { TFieldSignature } from '@documenso/lib/types/field';
import { FieldType } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleSignatureFieldClick } from './signature-field';

const { removeDialogCall, signatureDialogCall } = vi.hoisted(() => ({
  removeDialogCall: vi.fn(),
  signatureDialogCall: vi.fn(),
}));

vi.mock('~/components/dialogs/sign-field-signature-remove-dialog', () => ({
  SignFieldSignatureRemoveDialog: { call: removeDialogCall },
}));

vi.mock('~/components/dialogs/sign-field-signature-dialog', () => ({
  SignFieldSignatureDialog: { call: signatureDialogCall },
}));

const signedField = { type: FieldType.SIGNATURE, inserted: true } as TFieldSignature;

describe('handleSignatureFieldClick on a signed field (DEV-20654)', () => {
  beforeEach(() => {
    removeDialogCall.mockReset();
    signatureDialogCall.mockReset();
  });

  it('keeps the signature when the signer chooses Keep', async () => {
    removeDialogCall.mockResolvedValue(false);

    await expect(handleSignatureFieldClick({ field: signedField, signature: 'sig' })).resolves.toBeNull();
    expect(removeDialogCall).toHaveBeenCalledOnce();
  });

  it('removes the signature only after the signer chooses Remove', async () => {
    removeDialogCall.mockResolvedValue(true);

    await expect(handleSignatureFieldClick({ field: signedField, signature: 'sig' })).resolves.toEqual({
      type: FieldType.SIGNATURE,
      value: null,
    });
    expect(removeDialogCall).toHaveBeenCalledOnce();
    expect(signatureDialogCall).not.toHaveBeenCalled();
  });
});
