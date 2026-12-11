import { REEVE_SIGN_ADMISSION_API_URL, REEVE_SIGN_ADMISSION_TIMEOUT_MS } from '../../constants/sign-admission';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { logger } from '../../utils/logger';
import { fetchWithTimeout } from '../../utils/timeout';
import { REEVE_SHARED_HMAC_SECRET } from '../compliance/constants';
import { buildSignedHeaders } from '../compliance/sign-request';

/**
 * DEV-21702: the fork's side of the text-code lane.
 *
 * reeve-services owns the phone and the code: it texts a code to the phone it
 * stored for this envelope's recipient (Auth0 passwordless, `api/services/sign/otp.py`)
 * and checks it. The fork names the envelope and recipient only; it never
 * holds the phone number or the code beyond forwarding the signer's guess, and
 * neither is ever logged here.
 *
 * Signed like admission (`sign-admission/admit-send.ts`): HMAC over
 * `{timestamp}.{body}` with `REEVE_SHARED_HMAC_SECRET`, posted to the same
 * reeve-services base URL. Fails closed: unset config, a timeout or a network
 * error is "couldn't send a code", never a pass.
 */
export const TEXT_CODE_START_PATH = '/api/sign/v1/internal/text-code/start';
export const TEXT_CODE_CONFIRM_PATH = '/api/sign/v1/internal/text-code/confirm';

export const TEXT_CODE_MESSAGES = {
  unavailable: "We couldn't send a code right now. Try again shortly.",
  noPhone: 'This signing link has no phone number to text. Ask the sender for a new link.',
  rateLimited: 'Too many codes requested. Wait a few minutes, then try again.',
  invalid: 'That code is wrong. Check it and try again.',
  expired: 'That code has expired. Send a new one.',
  attemptsExceeded: 'Too many wrong tries. Send a new code.',
} as const;

type TextCodeTarget = {
  /** The v2 envelope id (`envelope_...`). */
  envelopeId: string;
  /** The numeric v1 document id, as admission sends it. */
  legacyDocumentId: number;
  recipientId: number;
};

type ErrorBody = { error?: { code?: unknown; retry_after_seconds?: unknown } };

const fail = (code: AppErrorCode, message: string, statusCode: number) =>
  new AppError(code, { message, userMessage: message, statusCode });

/** Server refusal codes mapped to what the signer sees. Anything else is "unavailable". */
const REFUSALS: Record<string, () => AppError> = {
  text_code_no_phone: () => fail(AppErrorCode.NOT_SETUP, TEXT_CODE_MESSAGES.noPhone, 400),
  text_code_rate_limited: () => fail(AppErrorCode.TOO_MANY_REQUESTS, TEXT_CODE_MESSAGES.rateLimited, 429),
  text_code_invalid: () => fail(AppErrorCode.TWO_FACTOR_AUTH_FAILED, TEXT_CODE_MESSAGES.invalid, 401),
  text_code_expired: () => fail(AppErrorCode.EXPIRED_CODE, TEXT_CODE_MESSAGES.expired, 400),
  text_code_attempts_exceeded: () => fail(AppErrorCode.TOO_MANY_REQUESTS, TEXT_CODE_MESSAGES.attemptsExceeded, 429),
};

const unavailable = () => fail(AppErrorCode.UNKNOWN_ERROR, TEXT_CODE_MESSAGES.unavailable, 503);

const post = async (path: string, target: TextCodeTarget, extra: Record<string, string> = {}) => {
  const event = path === TEXT_CODE_START_PATH ? 'sign_text_code_start' : 'sign_text_code_confirm';
  const logContext = { event, envelopeId: target.envelopeId, recipientId: target.recipientId };

  const baseUrl = REEVE_SIGN_ADMISSION_API_URL();
  const secret = REEVE_SHARED_HMAC_SECRET();

  if (!baseUrl || !secret) {
    logger.error({ ...logContext, outcome: 'not_configured' });

    throw unavailable();
  }

  const body = JSON.stringify({
    envelope_id: target.envelopeId,
    document_id: String(target.legacyDocumentId),
    recipient_id: target.recipientId,
    ...extra,
  });

  let response: Response;
  let payload: unknown;

  try {
    response = await fetchWithTimeout(new URL(path, baseUrl), {
      method: 'POST',
      headers: { ...buildSignedHeaders(secret, body), 'Content-Type': 'application/json' },
      body,
      timeoutMs: REEVE_SIGN_ADMISSION_TIMEOUT_MS(),
    });

    payload = await response.json().catch(() => null);
  } catch (err) {
    logger.error({ ...logContext, outcome: 'request_error', error: err instanceof Error ? err.name : 'unknown' });

    throw unavailable();
  }

  if (response.status === 200) {
    // A 200 whose body never arrived or did not parse is a service failure,
    // never a wrong code.
    if (!payload || typeof payload !== 'object') {
      logger.error({ ...logContext, outcome: 'unreadable_body' });

      throw unavailable();
    }

    return payload as Record<string, unknown>;
  }

  const errorCode = (payload as ErrorBody | null)?.error?.code;
  const refusal = typeof errorCode === 'string' ? REFUSALS[errorCode] : undefined;

  // Status and code only: the body could echo the destination (DEV-17675).
  logger.warn({ ...logContext, outcome: 'refused', status: response.status, code: refusal ? errorCode : null });

  throw refusal ? refusal() : unavailable();
};

/** Asks reeve-services to text a fresh code to the phone it stored for this recipient. */
export const startTextCode = async (target: TextCodeTarget): Promise<{ expiresInSeconds: number | null }> => {
  const payload = await post(TEXT_CODE_START_PATH, target);

  if (payload.sent !== true) {
    throw unavailable();
  }

  const expiresIn = payload.expires_in_seconds;

  return { expiresInSeconds: typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : null };
};

/** Checks the signer's code. Resolves only when reeve-services confirmed it for exactly this recipient. */
export const confirmTextCode = async (target: TextCodeTarget & { code: string }): Promise<void> => {
  const { code, ...rest } = target;

  const payload = await post(TEXT_CODE_CONFIRM_PATH, rest, { code });

  if (payload.verified !== true) {
    throw fail(AppErrorCode.TWO_FACTOR_AUTH_FAILED, TEXT_CODE_MESSAGES.invalid, 401);
  }
};
