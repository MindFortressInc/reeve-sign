import { createHmac, timingSafeEqual } from 'node:crypto';

import { prisma } from '@documenso/prisma';
import type { Envelope, Recipient } from '@prisma/client';
import { RecipientDeliveryChannel } from '@prisma/client';
import { tryGetContext } from 'hono/context-storage';
import { generateCookie } from 'hono/cookie';
import { parse } from 'hono/utils/cookie';
import { z } from 'zod';

import { useSecureCookies } from '../../constants/auth';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { DocumentAuth } from '../../types/document-auth';
import { extractDocumentAuthMethods } from '../../utils/document-auth';
import { env } from '../../utils/env';

/**
 * DEV-21702 text-code pass.
 *
 * A recipient whose access auth is `SMS_CODE` must confirm a code texted to the
 * phone Reeve stored for them before the server serves the document, accepts a
 * field, or completes. The confirm route mints this pass and sets it as an
 * HttpOnly cookie, so the browser that proved the code is the one that signs:
 * a forwarded link alone opens nothing.
 *
 * The pass is bound to one recipient, its envelope and its current signing
 * token, and expires. It holds no code and no phone number.
 */
export const TEXT_CODE_PASS_TTL_MS = 12 * 60 * 60 * 1000;

const COOKIE_PREFIX = 'reeve_text_code_';

const ZTextCodePassPayloadSchema = z.object({
  recipientId: z.number(),
  envelopeId: z.string(),
  expiresAt: z.number(),
});

type TextCodeRecipient = Pick<Recipient, 'id' | 'envelopeId' | 'token'>;

/** Domain-separated from NEXTAUTH_SECRET's other uses (session/CSRF cookies, DEV-654 handoff). */
const getSigningKey = () => {
  const authSecret = env('NEXTAUTH_SECRET');

  if (!authSecret) {
    throw new Error('NEXTAUTH_SECRET is not set');
  }

  return createHmac('sha256', authSecret).update('reeve-sign:dev-21702:text-code-pass').digest();
};

const sign = (encodedPayload: string, token: string) =>
  createHmac('sha256', getSigningKey()).update(`${encodedPayload}.${token}`).digest('base64url');

export const getTextCodePassCookieName = (recipientId: number) => `${COOKIE_PREFIX}${recipientId}`;

export const mintTextCodePass = (recipient: TextCodeRecipient, now = Date.now()): string => {
  const encodedPayload = Buffer.from(
    JSON.stringify({
      recipientId: recipient.id,
      envelopeId: recipient.envelopeId,
      expiresAt: now + TEXT_CODE_PASS_TTL_MS,
    }),
    'utf8',
  ).toString('base64url');

  return `${encodedPayload}.${sign(encodedPayload, recipient.token)}`;
};

/** True only for an untampered, unexpired pass minted for exactly this recipient. Never throws on input. */
export const verifyTextCodePass = (
  pass: string | null | undefined,
  recipient: TextCodeRecipient,
  now = Date.now(),
): boolean => {
  if (!pass) {
    return false;
  }

  const [encodedPayload, signature, ...rest] = pass.split('.');

  if (!encodedPayload || !signature || rest.length > 0) {
    return false;
  }

  const expected = Buffer.from(sign(encodedPayload, recipient.token), 'utf8');
  const provided = Buffer.from(signature, 'utf8');

  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    return false;
  }

  try {
    const payload = ZTextCodePassPayloadSchema.parse(
      JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')),
    );

    return (
      payload.recipientId === recipient.id && payload.envelopeId === recipient.envelopeId && payload.expiresAt > now
    );
  } catch {
    return false;
  }
};

/** Reads one cookie value from a raw Cookie header (Hono's own parser). */
export const readCookie = (cookieHeader: string | null | undefined, name: string): string | null => {
  if (!cookieHeader) {
    return null;
  }

  return parse(cookieHeader, name)[name] ?? null;
};

/**
 * The Cookie header of the request being served. Every web entry point (loaders,
 * tRPC, the file routes) runs inside Hono's `contextStorage()`; outside a
 * request (jobs, scripts) there is none, so a text-code recipient is refused.
 */
const getRequestCookieHeader = (): string | null => {
  return tryGetContext()?.req.header('cookie') ?? null;
};

/**
 * SameSite=Lax on purpose: the pass only has to ride same-site requests from the
 * signing page. Embeds (cross-site iframes) therefore never carry it, so a
 * text-code recipient cannot sign inside an embed; that path fails closed.
 */
export const buildTextCodePassCookie = (recipient: TextCodeRecipient, pass: string) => {
  return generateCookie(getTextCodePassCookieName(recipient.id), pass, {
    path: '/',
    maxAge: Math.floor(TEXT_CODE_PASS_TTL_MS / 1000),
    httpOnly: true,
    sameSite: 'Lax',
    secure: useSecureCookies,
  });
};

type TextCodeRequirementOptions = {
  documentAuthOptions: Envelope['authOptions'];
  recipient: Pick<Recipient, 'authOptions'>;
};

export const isTextCodeRequired = ({ documentAuthOptions, recipient }: TextCodeRequirementOptions) => {
  const { derivedRecipientAccessAuth } = extractDocumentAuthMethods({
    documentAuth: documentAuthOptions,
    recipientAuth: recipient.authOptions,
  });

  return derivedRecipientAccessAuth.includes(DocumentAuth.SMS_CODE);
};

/** Whether the current request carries a valid pass for this recipient. */
export const hasTextCodePass = (recipient: TextCodeRecipient, cookieHeader = getRequestCookieHeader()) => {
  return verifyTextCodePass(readCookie(cookieHeader, getTextCodePassCookieName(recipient.id)), recipient);
};

/**
 * What the signing and completion pages need to show the code step, or null
 * when this request needs none (no text code, or this browser holds the pass).
 * The destination is shown only when it is a masked phone.
 */
export const getTextCodePrompt = ({
  documentAuthOptions,
  recipient,
}: TextCodeRequirementOptions & {
  recipient: TextCodeRecipient & Pick<Recipient, 'authOptions' | 'deliveryChannel' | 'deliveryDestination'>;
}) => {
  if (!isTextCodeRequired({ documentAuthOptions, recipient }) || hasTextCodePass(recipient)) {
    return null;
  }

  return {
    destination: recipient.deliveryChannel === RecipientDeliveryChannel.SMS ? recipient.deliveryDestination : null,
  };
};

export const TEXT_CODE_REQUIRED_MESSAGE = 'Enter the code we texted you to open this document.';

/**
 * Throws UNAUTHORIZED when the recipient needs a text code and this request has
 * no valid pass. A no-op for every other recipient.
 */
export const assertTextCodeAccess = (
  options: TextCodeRequirementOptions & { recipient: TextCodeRecipient & Pick<Recipient, 'authOptions'> },
) => {
  if (!isTextCodeRequired(options)) {
    return;
  }

  if (!hasTextCodePass(options.recipient)) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, {
      message: TEXT_CODE_REQUIRED_MESSAGE,
      userMessage: TEXT_CODE_REQUIRED_MESSAGE,
      statusCode: 401,
    });
  }
};

/**
 * The same check for routes that hold only the signing token (the token file
 * routes, attachment and field-file reads). An unknown token is left to the
 * route's own not-found handling. A boolean, for Hono routes that answer 404.
 */
export const hasTextCodeAccessByToken = async ({ token }: { token: string }) => {
  const recipient = await prisma.recipient.findFirst({
    where: { token },
    select: {
      id: true,
      envelopeId: true,
      token: true,
      authOptions: true,
      envelope: { select: { authOptions: true } },
    },
  });

  if (!recipient) {
    return true;
  }

  return (
    !isTextCodeRequired({ documentAuthOptions: recipient.envelope.authOptions, recipient }) ||
    hasTextCodePass(recipient)
  );
};

export const assertTextCodeAccessByToken = async ({ token }: { token: string }) => {
  if (!(await hasTextCodeAccessByToken({ token }))) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, {
      message: TEXT_CODE_REQUIRED_MESSAGE,
      userMessage: TEXT_CODE_REQUIRED_MESSAGE,
      statusCode: 401,
    });
  }
};
