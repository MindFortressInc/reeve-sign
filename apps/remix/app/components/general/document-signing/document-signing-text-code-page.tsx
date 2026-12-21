import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { trpc } from '@documenso/trpc/react';
import { Alert } from '@documenso/ui/primitives/alert';
import { Button } from '@documenso/ui/primitives/button';
import { Input } from '@documenso/ui/primitives/input';
import { Label } from '@documenso/ui/primitives/label';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Trans } from '@lingui/react/macro';
import { useState } from 'react';
import { useRevalidator } from 'react-router';

export type DocumentSigningTextCodePageViewProps = {
  token: string;
  /** Masked phone Reeve recorded at create ("•••• 4321"); never the full number. */
  destination: string | null;
};

/**
 * DEV-21702: shown instead of the document to a signer whose access auth is a
 * text code. The server sets an HttpOnly pass cookie when the code checks out;
 * revalidating then loads the document. Errors stay on screen.
 */
export const DocumentSigningTextCodePageView = ({ token, destination }: DocumentSigningTextCodePageViewProps) => {
  const { _ } = useLingui();
  const revalidator = useRevalidator();

  const [code, setCode] = useState('');
  const [hasSentCode, setHasSentCode] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { mutateAsync: requestTextCode, isPending: isRequesting } =
    trpc.document.accessAuth.requestTextCode.useMutation();

  const { mutateAsync: confirmTextCode, isPending: isConfirming } =
    trpc.document.accessAuth.confirmTextCode.useMutation();

  const toMessage = (err: unknown) => {
    const appError = AppError.parseError(err);

    if (appError.userMessage) {
      return appError.userMessage;
    }

    if (appError.code === AppErrorCode.TOO_MANY_REQUESTS) {
      return _(msg`Too many tries. Wait a few minutes, then try again.`);
    }

    return _(msg`Something went wrong. Try again.`);
  };

  const onSendCode = async () => {
    setError(null);

    try {
      await requestTextCode({ token });

      setHasSentCode(true);
      setCode('');
    } catch (err) {
      setError(toMessage(err));
    }
  };

  const onVerify = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!/^\d{4,10}$/.test(code.trim())) {
      setError(_(msg`Enter the code from the text.`));
      return;
    }

    try {
      await confirmTextCode({ token, code: code.trim() });

      await revalidator.revalidate();
    } catch (err) {
      setError(toMessage(err));
    }
  };

  return (
    <div className="mx-auto flex h-[70vh] w-full max-w-md flex-col items-center justify-center px-4">
      <div className="w-full">
        <h1 className="font-semibold text-3xl">
          <Trans>Verify your phone</Trans>
        </h1>

        <p className="mt-2 text-muted-foreground text-sm">
          {destination ? (
            <Trans>
              We'll text a code to <strong>{destination}</strong>. Enter it to open the document.
            </Trans>
          ) : (
            <Trans>We'll text a code to your phone. Enter it to open the document.</Trans>
          )}
        </p>

        {error && (
          <Alert variant="destructive" padding="tight" className="mt-4 text-sm" data-testid="text-code-error">
            {error}
          </Alert>
        )}

        {hasSentCode ? (
          <form className="mt-4 space-y-3" onSubmit={onVerify}>
            <fieldset className="space-y-3" disabled={isConfirming || isRequesting || revalidator.state === 'loading'}>
              <Label htmlFor="text-code">
                <Trans>Code</Trans>
              </Label>

              <Input
                id="text-code"
                name="text-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={10}
                autoFocus
              />

              <Button className="w-full" type="submit" loading={isConfirming || revalidator.state === 'loading'}>
                <Trans>Verify</Trans>
              </Button>

              <Button className="w-full" type="button" variant="ghost" onClick={onSendCode} loading={isRequesting}>
                <Trans>Send again</Trans>
              </Button>
            </fieldset>
          </form>
        ) : (
          <Button className="mt-4 w-full" type="button" onClick={onSendCode} loading={isRequesting}>
            <Trans>Send code</Trans>
          </Button>
        )}
      </div>
    </div>
  );
};
