import { assertRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { confirmTextCodeRateLimit, requestTextCodeRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limits';
import {
  confirmTextCodeForToken,
  requestTextCodeForToken,
} from '@documenso/lib/server-only/sign-text-code/text-code-access';

import { procedure } from '../trpc';
import {
  ZAccessAuthConfirmTextCodeRequestSchema,
  ZAccessAuthConfirmTextCodeResponseSchema,
  ZAccessAuthRequestTextCodeRequestSchema,
  ZAccessAuthRequestTextCodeResponseSchema,
} from './access-auth-text-code.types';

/**
 * DEV-21702: text a code to the phone Reeve stored for the recipient this
 * signing link belongs to. Unauthenticated, like the 2FA email request: the
 * signing token is the only credential the signer has at this point.
 */
export const accessAuthRequestTextCodeRoute = procedure
  .input(ZAccessAuthRequestTextCodeRequestSchema)
  .output(ZAccessAuthRequestTextCodeResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { token } = input;

    assertRateLimit(
      await requestTextCodeRateLimit.check({
        ip: ctx.metadata.requestMetadata.ipAddress ?? 'unknown',
        identifier: token,
      }),
    );

    const { expiresInSeconds } = await requestTextCodeForToken({ token });

    return { success: true, expiresInSeconds };
  });

/**
 * DEV-21702: check the code and, only when reeve-services confirms it, set the
 * HttpOnly pass cookie that the loaders, field signing, completion and the
 * token file routes require for this recipient.
 */
export const accessAuthConfirmTextCodeRoute = procedure
  .input(ZAccessAuthConfirmTextCodeRequestSchema)
  .output(ZAccessAuthConfirmTextCodeResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { token, code } = input;

    assertRateLimit(
      await confirmTextCodeRateLimit.check({
        ip: ctx.metadata.requestMetadata.ipAddress ?? 'unknown',
        identifier: token,
      }),
    );

    const { setCookie } = await confirmTextCodeForToken({ token, code });

    ctx.res.headers.append('Set-Cookie', setCookie);

    return { success: true };
  });
