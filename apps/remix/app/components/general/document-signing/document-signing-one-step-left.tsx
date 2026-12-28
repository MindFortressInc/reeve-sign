import { cn } from '@documenso/ui/lib/utils';
import { Alert, AlertDescription } from '@documenso/ui/primitives/alert';
import { Trans } from '@lingui/react/macro';
import { RecipientRole } from '@prisma/client';

export type DocumentSigningOneStepLeftProps = {
  role: RecipientRole;
  className?: string;
};

/**
 * Only signers and approvers fill in fields and then have to press a button to
 * finish. The other roles keep their own wording.
 */
export const hasOneStepLeftText = (role: RecipientRole) =>
  role === RecipientRole.SIGNER || role === RecipientRole.APPROVER;

export const DocumentSigningOneStepLeftText = ({ role }: Pick<DocumentSigningOneStepLeftProps, 'role'>) => {
  if (role === RecipientRole.APPROVER) {
    return <Trans>One step left: press Approve to finish</Trans>;
  }

  return <Trans>One step left: press Complete to finish</Trans>;
};

/**
 * DEV-22603: shown once every required field is filled in. The page can look
 * finished at that point, but the document stays unsigned until the recipient
 * presses the button and confirms.
 */
export const DocumentSigningOneStepLeft = ({ role, className }: DocumentSigningOneStepLeftProps) => {
  if (!hasOneStepLeftText(role)) {
    return null;
  }

  return (
    <Alert variant="warning" padding="tight" className={cn(className)}>
      <AlertDescription>
        <DocumentSigningOneStepLeftText role={role} />
      </AlertDescription>
    </Alert>
  );
};
