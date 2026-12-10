import { describe, expect, it } from 'vitest';

import { getOptionalEmailDialogProps } from './document-signing-complete-dialog';

// DEV-21707: on a V1 signing page, a recipient created without an email is
// offered an optional email at the end; everyone else gets the dialog as before.

describe('getOptionalEmailDialogProps', () => {
  it('changes nothing for a recipient who has an email', () => {
    expect(getOptionalEmailDialogProps({ name: 'Has Email', email: 'signer@example.com' })).toEqual({});
  });

  it('offers an optional email, with the known name locked, to a recipient without one', () => {
    expect(getOptionalEmailDialogProps({ name: 'Jeremy Kaufman', email: '' })).toEqual({
      recipientPayload: { name: 'Jeremy Kaufman', email: '' },
      isEmailOptional: true,
      disableNameInput: true,
    });
  });

  it('leaves the name editable when the recipient has neither name nor email', () => {
    expect(getOptionalEmailDialogProps({ name: '', email: '' })).toMatchObject({
      isEmailOptional: true,
      disableNameInput: false,
    });
  });
});
