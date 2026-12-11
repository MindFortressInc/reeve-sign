import { createHmac } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { envMock, loggerMock } = vi.hoisted(() => ({
  envMock: vi.fn(),
  loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../utils/env', () => ({ env: envMock }));
vi.mock('../../utils/logger', () => ({ logger: loggerMock }));

import { AppErrorCode } from '../../errors/app-error';
import {
  confirmTextCode,
  startTextCode,
  TEXT_CODE_CONFIRM_PATH,
  TEXT_CODE_MESSAGES,
  TEXT_CODE_START_PATH,
} from './text-code-client';

const SECRET = 'shared-secret';
const CODE = '483920';
const PHONE_DIGITS = '5550104321';

const target = { envelopeId: 'envelope_abc', legacyDocumentId: 42, recipientId: 7 };

const fetchMock = vi.fn();

const respond = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

/** Every log line and thrown message this client produced, as one string. */
const everythingLogged = () =>
  JSON.stringify([loggerMock.info.mock.calls, loggerMock.warn.mock.calls, loggerMock.error.mock.calls]);

describe('fork → reeve-services text-code lane (DEV-21702)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    loggerMock.info.mockReset();
    loggerMock.warn.mockReset();
    loggerMock.error.mockReset();
    envMock.mockImplementation(
      (name: string) =>
        ({ REEVE_SIGN_ADMISSION_API_URL: 'https://api.example.com', REEVE_SHARED_HMAC_SECRET: SECRET })[name],
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('start names the envelope and recipient only, signed like admission', async () => {
    respond(200, { sent: true, expires_in_seconds: 300 });

    await expect(startTextCode(target)).resolves.toEqual({ expiresInSeconds: 300 });

    const [url, init] = fetchMock.mock.calls[0];
    const body = init.body as string;

    expect(String(url)).toBe(`https://api.example.com${TEXT_CODE_START_PATH}`);
    expect(JSON.parse(body)).toEqual({ envelope_id: 'envelope_abc', document_id: '42', recipient_id: 7 });

    const timestamp = init.headers['X-Reeve-Timestamp'];
    const expected = `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex')}`;

    expect(init.headers['X-Reeve-Signature']).toBe(expected);
  });

  it('confirm forwards the code and resolves only on verified: true', async () => {
    respond(200, { verified: true });

    await expect(confirmTextCode({ ...target, code: CODE })).resolves.toBeUndefined();

    const [url, init] = fetchMock.mock.calls[0];

    expect(String(url)).toBe(`https://api.example.com${TEXT_CODE_CONFIRM_PATH}`);
    expect(JSON.parse(init.body as string)).toEqual({
      envelope_id: 'envelope_abc',
      document_id: '42',
      recipient_id: 7,
      code: CODE,
    });
  });

  it('a 200 without verified: true is a wrong code, never a pass', async () => {
    respond(200, { verified: false });

    await expect(confirmTextCode({ ...target, code: CODE })).rejects.toMatchObject({
      code: AppErrorCode.TWO_FACTOR_AUTH_FAILED,
      userMessage: TEXT_CODE_MESSAGES.invalid,
    });
  });

  it.each([
    [401, 'text_code_invalid', AppErrorCode.TWO_FACTOR_AUTH_FAILED, TEXT_CODE_MESSAGES.invalid],
    [400, 'text_code_expired', AppErrorCode.EXPIRED_CODE, TEXT_CODE_MESSAGES.expired],
    [429, 'text_code_attempts_exceeded', AppErrorCode.TOO_MANY_REQUESTS, TEXT_CODE_MESSAGES.attemptsExceeded],
    [429, 'text_code_rate_limited', AppErrorCode.TOO_MANY_REQUESTS, TEXT_CODE_MESSAGES.rateLimited],
  ])('maps %s %s to a message the signer sees', async (status, code, appCode, message) => {
    respond(status, { error: { code, message: `server text for ${PHONE_DIGITS}` } });

    await expect(confirmTextCode({ ...target, code: CODE })).rejects.toMatchObject({
      code: appCode,
      userMessage: message,
    });
  });

  it('a 200 whose body does not parse is "unavailable", never a wrong code', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));

    await expect(confirmTextCode({ ...target, code: CODE })).rejects.toMatchObject({
      userMessage: TEXT_CODE_MESSAGES.unavailable,
    });
  });

  it('start with no phone on file says so', async () => {
    respond(404, { error: { code: 'text_code_no_phone' } });

    await expect(startTextCode(target)).rejects.toMatchObject({ userMessage: TEXT_CODE_MESSAGES.noPhone });
  });

  it('fails closed when unconfigured, on network errors and on unknown refusals', async () => {
    envMock.mockReturnValue(undefined);
    await expect(startTextCode(target)).rejects.toMatchObject({ userMessage: TEXT_CODE_MESSAGES.unavailable });
    expect(fetchMock).not.toHaveBeenCalled();

    envMock.mockImplementation(
      (name: string) =>
        ({ REEVE_SIGN_ADMISSION_API_URL: 'https://api.example.com', REEVE_SHARED_HMAC_SECRET: SECRET })[name],
    );

    fetchMock.mockRejectedValueOnce(new Error(`connect failed for +1${PHONE_DIGITS}`));
    await expect(startTextCode(target)).rejects.toMatchObject({ userMessage: TEXT_CODE_MESSAGES.unavailable });

    respond(500, { error: { code: 'boom' } });
    await expect(confirmTextCode({ ...target, code: CODE })).rejects.toMatchObject({
      userMessage: TEXT_CODE_MESSAGES.unavailable,
    });
  });

  it('never logs the code or any phone digits, whatever the server or network says', async () => {
    respond(401, { error: { code: 'text_code_invalid', message: `wrong code ${CODE} for +1${PHONE_DIGITS}` } });
    await confirmTextCode({ ...target, code: CODE }).catch(() => null);

    fetchMock.mockRejectedValueOnce(new Error(`timeout texting +1${PHONE_DIGITS} code ${CODE}`));
    await confirmTextCode({ ...target, code: CODE }).catch(() => null);

    respond(503, { error: { code: 'weird', detail: `+1${PHONE_DIGITS}` } });
    await startTextCode(target).catch(() => null);

    const logged = everythingLogged();

    expect(loggerMock.warn).toHaveBeenCalled();
    expect(logged).not.toContain(CODE);
    expect(logged).not.toContain(PHONE_DIGITS);
  });
});
