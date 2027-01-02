import { jobs } from '@documenso/lib/jobs/client';
import { generateSampleWebhookPayload } from '@documenso/lib/server-only/webhooks/trigger/generate-sample-data';
import { createCallerFactory, router } from '@documenso/trpc/server/trpc';
import { findWebhookCallsRoute } from '@documenso/trpc/server/webhook-router/find-webhook-calls';
import { resendWebhookCallRoute } from '@documenso/trpc/server/webhook-router/resend-webhook-call';
import { WebhookTriggerEvents } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * DEV-23877: deliveries stored before signing tokens left the webhook payload
 * still hold them. Neither the webhook log nor a resend may hand them out.
 */

const { storedCall } = vi.hoisted(() => ({ storedCall: vi.fn() }));

vi.mock('@documenso/lib/client-only/providers/i18n-server', () => ({
  loadCatalog: vi.fn(async (lang: string) => ({ [lang]: {} })),
  allI18nInstances: Promise.resolve({}),
  getI18nInstance: vi.fn(async () => ({ _: (message: unknown) => message })),
}));
vi.mock('@documenso/lib/jobs/client', () => ({ jobs: { triggerJob: vi.fn() } }));
vi.mock('@documenso/prisma', () => ({
  prisma: {
    webhook: { findFirst: vi.fn(async () => ({ id: 'webhook_1' })) },
    webhookCall: {
      findFirst: vi.fn(async () => storedCall()),
      findMany: vi.fn(async () => [storedCall()]),
      count: vi.fn(async () => 1),
    },
  },
}));

const TOKEN = 'live-signing-token';

const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };

const caller = createCallerFactory(router({ find: findWebhookCallsRoute, resend: resendWebhookCallRoute }))({
  logger,
  session: { id: 'session' },
  user: { id: 1, email: 'admin@example.com', name: 'Admin' },
  teamId: 7,
  req: new Request('https://sign.test/api/trpc'),
  res: new Response(),
  metadata: { requestMetadata: {}, source: 'app', auth: null },
} as never);

describe('a delivery stored with signing tokens', () => {
  const sample = generateSampleWebhookPayload(WebhookTriggerEvents.DOCUMENT_SENT, 'https://example.com/hook');

  const withToken = (recipients: object[]) => recipients.map((recipient) => ({ ...recipient, token: TOKEN }));

  beforeEach(() => {
    vi.clearAllMocks();

    storedCall.mockReturnValue({
      id: 'call_1',
      webhookId: 'webhook_1',
      status: 'SUCCESS',
      event: sample.event,
      url: 'https://example.com/hook',
      responseCode: 200,
      responseHeaders: {},
      responseBody: null,
      createdAt: new Date(),
      requestBody: JSON.parse(
        JSON.stringify({
          ...sample,
          payload: {
            ...sample.payload,
            recipients: withToken(sample.payload.recipients),
            Recipient: withToken(sample.payload.Recipient),
          },
        }),
      ),
    });
  });

  it('is shown in the webhook log without them', async () => {
    const { data } = await caller.find({ webhookId: 'webhook_1' });

    expect(data[0].requestBody).toMatchObject({
      event: sample.event,
      payload: { recipients: [{ id: 52 }], Recipient: [{ id: 52 }] },
    });
    expect(JSON.stringify(data)).not.toContain(TOKEN);
  });

  it('is resent without them', async () => {
    await caller.resend({ webhookId: 'webhook_1', webhookCallId: 'call_1' });

    expect(jobs.triggerJob).toHaveBeenCalledOnce();

    const [job] = vi.mocked(jobs.triggerJob).mock.calls[0];

    expect(job).toMatchObject({
      payload: { isResend: true, data: { recipients: [{ id: 52 }], Recipient: [{ id: 52 }] } },
    });
    expect(JSON.stringify(job)).not.toContain(TOKEN);
  });
});
