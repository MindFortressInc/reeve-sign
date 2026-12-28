import { TRPCClientError } from '@trpc/client';
import { describe, expect, it } from 'vitest';

import { hasServerResponse } from './has-server-response';

describe('hasServerResponse (DEV-22603)', () => {
  it('is true when the server answered with an error', () => {
    const error = TRPCClientError.from({
      error: { message: 'Something went wrong', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } },
    });

    expect(hasServerResponse(error)).toBe(true);
  });

  it('is false when the request never reached the server', () => {
    expect(hasServerResponse(TRPCClientError.from(new TypeError('Failed to fetch')))).toBe(false);
  });

  it('is false for anything that is not a tRPC error', () => {
    expect(hasServerResponse(new Error('nope'))).toBe(false);
    expect(hasServerResponse(undefined)).toBe(false);
  });
});
