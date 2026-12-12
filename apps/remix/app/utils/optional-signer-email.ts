import type { Recipient } from '@prisma/client';

/**
 * DEV-21707: finish-dialog props for a V1 signing page. A recipient created
 * without an email is offered an optional email at the end (saved on the
 * recipient if given); anyone else gets the dialog exactly as before.
 *
 * `fullName` is the name typed on the page, used when the recipient has none.
 */
export const getOptionalEmailDialogProps = (recipient: Pick<Recipient, 'name' | 'email'>, fullName = '') => {
  if (recipient.email) {
    return {};
  }

  return {
    recipientPayload: { name: recipient.name || fullName, email: '' },
    isEmailOptional: true,
    disableNameInput: recipient.name !== '',
  };
};
