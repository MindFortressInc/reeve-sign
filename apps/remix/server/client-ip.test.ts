import { createRateLimitMiddleware } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { extractRequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

const CLIENT_IP = '203.0.113.7';

const proxiedHeaders = [
  // nginx appends the client IP and overwrites X-Real-IP.
  { 'x-forwarded-for': `1.1.1.1, ${CLIENT_IP}`, 'x-real-ip': CLIENT_IP },
  { 'x-forwarded-for': `2.2.2.2, ${CLIENT_IP}`, 'x-real-ip': CLIENT_IP },
  // Caddy sets X-Forwarded-For and passes X-Real-IP through.
  { 'x-forwarded-for': CLIENT_IP, 'x-real-ip': '192.0.2.18' },
];

describe('client IP behind the reverse proxy (DEV-12811)', () => {
  it('rate limits a client under the IP set by the proxy', async () => {
    const check = vi.fn().mockResolvedValue({ isLimited: false, remaining: 1, limit: 1, reset: new Date() });

    const app = new Hono();
    app.use(createRateLimitMiddleware({ check }));
    app.get('/', (c) => c.text('ok'));

    for (const headers of proxiedHeaders) {
      await app.request('/', { headers });
    }

    expect(check.mock.calls.map(([params]) => params.ip)).toEqual([CLIENT_IP, CLIENT_IP, CLIENT_IP]);
  });

  it('records the IP set by the proxy in request metadata', () => {
    const ips = proxiedHeaders.map(
      (headers) => extractRequestMetadata(new Request('https://sign.example/', { headers })).ipAddress,
    );

    expect(ips).toEqual([CLIENT_IP, CLIENT_IP, CLIENT_IP]);
  });
});
