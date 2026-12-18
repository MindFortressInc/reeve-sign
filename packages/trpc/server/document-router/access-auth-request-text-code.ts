import { createHash } from 'node:crypto';

import { assertRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { requestTextCodeRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limits';
import { requestTextCodeForToken } from '@documenso/lib/server-only/sign-text-code/text-code-access';

import { procedure } from '../trpc';
import {
  ZAccessAuthRequestTextCodeRequestSchema,
  ZAccessAuthRequestTextCodeResponseSchema,
} from './access-auth-request-text-code.types';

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
        // A digest, not the token: the limiter logs and stores its key, and the token is a bearer credential.
        identifier: createHash('sha256').update(token).digest('hex'),
      }),
    );

    const { expiresInSeconds } = await requestTextCodeForToken({ token });

    return { success: true, expiresInSeconds };
  });
