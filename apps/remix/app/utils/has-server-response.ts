/**
 * Whether a failed tRPC call got an answer from our server, as opposed to never
 * reaching it (offline, a dropped connection, a proxy error page). The client
 * only sets `data` when it could read a tRPC error back.
 */
export const hasServerResponse = (error: unknown): boolean => {
  if (!(error instanceof Error) || error.name !== 'TRPCClientError') {
    return false;
  }

  return 'data' in error && Boolean(error.data);
};
