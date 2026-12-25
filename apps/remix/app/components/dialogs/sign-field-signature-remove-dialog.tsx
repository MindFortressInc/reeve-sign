import { Button } from '@documenso/ui/primitives/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@documenso/ui/primitives/dialog';
import { Trans } from '@lingui/react/macro';
import { createCallable } from 'react-call';

export const SignFieldSignatureRemoveDialog = createCallable<Record<string, never>, boolean>(({ call }) => {
  return (
    <Dialog open={true} onOpenChange={(value) => (!value ? call.end(false) : null)}>
      <DialogContent position="center">
        <DialogHeader>
          <DialogTitle>
            <Trans>Remove signature?</Trans>
          </DialogTitle>

          <DialogDescription>
            <Trans>This field is already signed. Do you want to remove your signature from it?</Trans>
          </DialogDescription>
        </DialogHeader>

        <DialogFooter>
          <Button type="button" variant="secondary" onClick={() => call.end(false)}>
            <Trans>Keep</Trans>
          </Button>

          <Button type="button" variant="destructive" onClick={() => call.end(true)}>
            <Trans>Remove</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
