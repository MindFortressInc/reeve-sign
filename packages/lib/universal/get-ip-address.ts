import { z } from 'zod';

const ZTrustedIpSchema = z.string().ip();

/**
 * Client IP for rate limits, logs and audit records, where a spoofable value
 * is a bypass. It never reads the FIRST X-Forwarded-For entry: proxies append
 * to a client-supplied header, so that entry is whatever the client sent.
 *
 * - X-Real-IP first: the production nginx sets it to `$remote_addr`,
 *   overwriting any client value (deploy/nginx/sign.meetreeve.com.conf), and
 *   the app port is bound to 127.0.0.1, so nothing reaches it unproxied.
 * - Else the LAST X-Forwarded-For entry, the one the nearest proxy appended.
 *
 * Returns undefined when neither is a valid IP.
 */
export const getTrustedIpAddress = (req: Request): string | undefined => {
  const realIp = ZTrustedIpSchema.safeParse(req.headers.get('x-real-ip')?.trim());

  if (realIp.success) {
    return realIp.data;
  }

  const lastForwarded = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim();
  const forwarded = ZTrustedIpSchema.safeParse(lastForwarded);

  return forwarded.success ? forwarded.data : undefined;
};
