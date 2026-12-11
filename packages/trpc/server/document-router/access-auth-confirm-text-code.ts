import { createHash } from 'node:crypto';

import { assertRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { confirmTextCodeRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limits';
import { confirmTextCodeForToken } from '@documenso/lib/server-only/sign-text-code/text-code-access';

import { procedure } from '../trpc';
import {
  ZAccessAuthConfirmTextCodeRequestSchema,
  ZAccessAuthConfirmTextCodeResponseSchema,
} from './access-auth-confirm-text-code.types';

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
        // A digest, not the token: the limiter logs and stores its key, and the token is a bearer credential.
        identifier: createHash('sha256').update(token).digest('hex'),
      }),
    );

    const { setCookie } = await confirmTextCodeForToken({ token, code });

    ctx.res.headers.append('Set-Cookie', setCookie);

    return { success: true };
  });
