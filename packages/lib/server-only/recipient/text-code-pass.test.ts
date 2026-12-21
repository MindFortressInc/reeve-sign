import { beforeEach, describe, expect, it, vi } from 'vitest';

const { tryGetContextMock, recipientFindFirstMock } = vi.hoisted(() => ({
  tryGetContextMock: vi.fn(),
  recipientFindFirstMock: vi.fn(),
}));

vi.mock('hono/context-storage', () => ({ tryGetContext: tryGetContextMock }));

vi.mock('@documenso/prisma', () => ({
  prisma: { recipient: { findFirst: recipientFindFirstMock } },
}));

vi.mock('../../constants/auth', () => ({ useSecureCookies: true }));

vi.mock('../../utils/env', () => ({
  env: (name: string) => ({ NEXTAUTH_SECRET: 'test-secret', NEXT_PUBLIC_WEBAPP_URL: 'https://sign.example.com' })[name],
}));

import { AppErrorCode } from '../../errors/app-error';
import {
  assertTextCodeAccess,
  buildTextCodePassCookie,
  getTextCodePassCookieName,
  hasTextCodeAccessByToken,
  mintTextCodePass,
  readCookie,
  TEXT_CODE_PASS_TTL_MS,
  verifyTextCodePass,
} from './text-code-pass';

const SMS_AUTH = { accessAuth: ['SMS_CODE' as const], actionAuth: [] };

const recipientA = { id: 11, envelopeId: 'envelope_a', token: 'token-a', authOptions: SMS_AUTH };
const recipientB = { id: 12, envelopeId: 'envelope_a', token: 'token-b', authOptions: SMS_AUTH };

/** Simulates the request the server is handling, with this Cookie header. */
const withRequestCookie = (cookie: string | null) => {
  tryGetContextMock.mockReturnValue({ req: { header: (name: string) => (name === 'cookie' ? cookie : undefined) } });
};

const cookieFor = (recipient: typeof recipientA, pass: string) => `${getTextCodePassCookieName(recipient.id)}=${pass}`;

describe('text-code pass (DEV-21702)', () => {
  beforeEach(() => {
    tryGetContextMock.mockReset();
    recipientFindFirstMock.mockReset();
  });

  it('accepts a pass minted for this recipient, and refuses it for another recipient on the same envelope', () => {
    const pass = mintTextCodePass(recipientA);

    expect(verifyTextCodePass(pass, recipientA)).toBe(true);
    expect(verifyTextCodePass(pass, recipientB)).toBe(false);
  });

  it('refuses a pass once it expires', () => {
    const now = Date.now();
    const pass = mintTextCodePass(recipientA, now);

    expect(verifyTextCodePass(pass, recipientA, now + TEXT_CODE_PASS_TTL_MS - 1)).toBe(true);
    expect(verifyTextCodePass(pass, recipientA, now + TEXT_CODE_PASS_TTL_MS + 1)).toBe(false);
  });

  it('refuses a pass after the signing token changes (a re-issued link)', () => {
    const pass = mintTextCodePass(recipientA);

    expect(verifyTextCodePass(pass, { ...recipientA, token: 'token-a-reissued' })).toBe(false);
  });

  it('refuses tampered, malformed and empty passes without throwing', () => {
    const pass = mintTextCodePass(recipientA);
    const [payload, signature] = pass.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ recipientId: recipientB.id, envelopeId: 'envelope_a', expiresAt: Date.now() + 60_000 }),
    ).toString('base64url');

    expect(verifyTextCodePass(`${forgedPayload}.${signature}`, recipientB)).toBe(false);
    expect(verifyTextCodePass(`${payload}.x${signature}`, recipientA)).toBe(false);
    expect(verifyTextCodePass(`${pass}.extra`, recipientA)).toBe(false);
    expect(verifyTextCodePass('not-a-pass', recipientA)).toBe(false);
    expect(verifyTextCodePass('', recipientA)).toBe(false);
    expect(verifyTextCodePass(null, recipientA)).toBe(false);
  });

  it('sets an HttpOnly, SameSite=Lax, Secure cookie per recipient that carries no code or phone', () => {
    const pass = mintTextCodePass(recipientA);
    const cookie = buildTextCodePassCookie(recipientA, pass);

    expect(cookie).toContain(`reeve_text_code_11=${pass}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie.toLowerCase()).toContain('samesite=lax');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('Path=/');

    const payload = JSON.parse(Buffer.from(pass.split('.')[0], 'base64url').toString('utf8'));

    expect(Object.keys(payload).sort()).toEqual(['envelopeId', 'expiresAt', 'recipientId']);
  });

  it('reads one cookie out of a Cookie header', () => {
    expect(readCookie('a=1; reeve_text_code_11=abc.def; b=2', 'reeve_text_code_11')).toBe('abc.def');
    expect(readCookie('reeve_text_code_111=x', 'reeve_text_code_11')).toBeNull();
    expect(readCookie(null, 'reeve_text_code_11')).toBeNull();
  });

  describe('assertTextCodeAccess', () => {
    it('refuses a text-code recipient when the request has no pass', () => {
      withRequestCookie(null);

      expect(() => assertTextCodeAccess({ documentAuthOptions: null, recipient: recipientA })).toThrow(
        expect.objectContaining({ code: AppErrorCode.UNAUTHORIZED }),
      );
    });

    it("refuses recipient B with recipient A's pass", () => {
      withRequestCookie(cookieFor(recipientB, mintTextCodePass(recipientA)));

      expect(() => assertTextCodeAccess({ documentAuthOptions: null, recipient: recipientB })).toThrow(
        expect.objectContaining({ code: AppErrorCode.UNAUTHORIZED }),
      );
    });

    it('allows the recipient whose pass the request carries', () => {
      withRequestCookie(cookieFor(recipientA, mintTextCodePass(recipientA)));

      expect(() => assertTextCodeAccess({ documentAuthOptions: null, recipient: recipientA })).not.toThrow();
    });

    it('refuses outside a request (jobs, scripts): there is no pass to read', () => {
      tryGetContextMock.mockReturnValue(undefined);

      expect(() => assertTextCodeAccess({ documentAuthOptions: null, recipient: recipientA })).toThrow();
    });

    it('is a no-op for a recipient without the text-code auth', () => {
      withRequestCookie(null);

      expect(() =>
        assertTextCodeAccess({
          documentAuthOptions: null,
          recipient: { ...recipientA, authOptions: { accessAuth: [], actionAuth: [] } },
        }),
      ).not.toThrow();
    });
  });

  describe('hasTextCodeAccessByToken (token file routes)', () => {
    it('is false for a text-code recipient without a pass, true with one', async () => {
      recipientFindFirstMock.mockResolvedValue({ ...recipientA, envelope: { authOptions: null } });

      withRequestCookie(null);
      await expect(hasTextCodeAccessByToken({ token: 'token-a' })).resolves.toBe(false);

      withRequestCookie(cookieFor(recipientA, mintTextCodePass(recipientA)));
      await expect(hasTextCodeAccessByToken({ token: 'token-a' })).resolves.toBe(true);
    });
  });
});
