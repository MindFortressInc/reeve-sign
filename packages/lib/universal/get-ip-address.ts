import { z } from 'zod';

const ZTrustedIpSchema = z.string().ip();

/**
 * Client IP for rate limits, logs and audit records. The app must be behind a
 * trusted proxy that sets or appends to X-Forwarded-For, or sets X-Real-IP.
 *
 * Prefer the last X-Forwarded-For entry set by the proxy. Both nginx and Caddy
 * populate it, but Caddy passes X-Real-IP through by default.
 *
 * Returns undefined when neither is a valid IP.
 */
export const getTrustedIpAddress = (req: Request): string | undefined => {
  const lastForwarded = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim();
  const forwarded = ZTrustedIpSchema.safeParse(lastForwarded);

  if (forwarded.success) {
    return forwarded.data;
  }

  const realIp = ZTrustedIpSchema.safeParse(req.headers.get('x-real-ip')?.trim());

  return realIp.success ? realIp.data : undefined;
};
