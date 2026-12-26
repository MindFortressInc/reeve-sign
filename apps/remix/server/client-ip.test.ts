import { createRateLimitMiddleware } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { extractRequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// What production nginx sends for one client that forges a new X-Forwarded-For
// on each request: it appends the real address and overwrites X-Real-IP.
const CLIENT_IP = '203.0.113.7';

const forgedHeaders = ['1.1.1.1', '2.2.2.2'].map((forgedIp) => ({
  'x-forwarded-for': `${forgedIp}, ${CLIENT_IP}`,
  'x-real-ip': CLIENT_IP,
}));

describe('client IP behind the production proxy (DEV-12811)', () => {
  it('rate limits a client under its real IP when it forges X-Forwarded-For', async () => {
    const check = vi.fn().mockResolvedValue({ isLimited: false, remaining: 1, limit: 1, reset: new Date() });

    const app = new Hono();
    app.use(createRateLimitMiddleware({ check }));
    app.get('/', (c) => c.text('ok'));

    for (const headers of forgedHeaders) {
      await app.request('/', { headers });
    }

    expect(check.mock.calls.map(([params]) => params.ip)).toEqual([CLIENT_IP, CLIENT_IP]);
  });

  it('records the real IP in request metadata when X-Forwarded-For is forged', () => {
    const ips = forgedHeaders.map(
      (headers) => extractRequestMetadata(new Request('https://sign.example/', { headers })).ipAddress,
    );

    expect(ips).toEqual([CLIENT_IP, CLIENT_IP]);
  });
});
