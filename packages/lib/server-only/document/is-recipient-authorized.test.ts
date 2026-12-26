import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DocumentAuth } from '../../types/document-auth';

const {
  userFindFirstMock,
  extractDocumentAuthMethodsMock,
  verifyPasswordMock,
  verifyTwoFactorAuthenticationTokenMock,
  validateTwoFactorTokenFromEmailMock,
  hasTextCodePassMock,
} = vi.hoisted(() => ({
  hasTextCodePassMock: vi.fn(),
  userFindFirstMock: vi.fn(),
  extractDocumentAuthMethodsMock: vi.fn(),
  verifyPasswordMock: vi.fn(),
  verifyTwoFactorAuthenticationTokenMock: vi.fn(),
  validateTwoFactorTokenFromEmailMock: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    user: { findFirst: userFindFirstMock },
    passkey: { findFirst: vi.fn() },
    verificationToken: { delete: vi.fn() },
  },
}));

vi.mock('../../utils/document-auth', () => ({
  extractDocumentAuthMethods: extractDocumentAuthMethodsMock,
}));

vi.mock('../2fa/verify-password', () => ({
  verifyPassword: verifyPasswordMock,
}));

vi.mock('../2fa/verify-2fa-token', () => ({
  verifyTwoFactorAuthenticationToken: verifyTwoFactorAuthenticationTokenMock,
}));

vi.mock('../2fa/email/validate-2fa-token-from-email', () => ({
  validateTwoFactorTokenFromEmail: validateTwoFactorTokenFromEmailMock,
}));

vi.mock('../recipient/text-code-pass', () => ({
  hasTextCodePass: hasTextCodePassMock,
}));

import { isRecipientAuthorized } from './is-recipient-authorized';

const HOST_USER_ID = 1;
const RECIPIENT_USER_ID = 2;

const recipient = {
  id: 7,
  token: 'recipient-token',
  email: 'recipient@example.com',
  authOptions: { accessAuth: [], actionAuth: [] },
  envelopeId: 'envelope-1',
};

describe('isRecipientAuthorized ACTION auth — recipient-account binding (DEV-654 handoff regression)', () => {
  beforeEach(() => {
    userFindFirstMock.mockReset();
    extractDocumentAuthMethodsMock.mockReset();
    verifyPasswordMock.mockReset();
    verifyTwoFactorAuthenticationTokenMock.mockReset();
    validateTwoFactorTokenFromEmailMock.mockReset();
  });

  it("PASSWORD: rejects a DIFFERENT logged-in account's correct password (host credentials must never satisfy another recipient's ACTION auth)", async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [],
      derivedRecipientActionAuth: [DocumentAuth.PASSWORD],
    });
    // The RECIPIENT's own account is a different user than whoever is logged in (the host).
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });
    // Host's own password is genuinely correct for the host's own account.
    verifyPasswordMock.mockResolvedValue(true);

    const result = await isRecipientAuthorized({
      type: 'ACTION',
      documentAuthOptions: null,
      recipient,
      userId: HOST_USER_ID,
      authOptions: { type: DocumentAuth.PASSWORD, password: 'hosts-own-correct-password' },
    });

    expect(result).toBe(false);
    expect(verifyPasswordMock).not.toHaveBeenCalled();
  });

  it("PASSWORD: accepts the recipient's own account with their own correct password (regression: existing behavior preserved)", async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [],
      derivedRecipientActionAuth: [DocumentAuth.PASSWORD],
    });
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });
    verifyPasswordMock.mockResolvedValue(true);

    const result = await isRecipientAuthorized({
      type: 'ACTION',
      documentAuthOptions: null,
      recipient,
      userId: RECIPIENT_USER_ID,
      authOptions: { type: DocumentAuth.PASSWORD, password: 'recipients-own-correct-password' },
    });

    expect(result).toBe(true);
    expect(verifyPasswordMock).toHaveBeenCalledWith({
      userId: RECIPIENT_USER_ID,
      password: 'recipients-own-correct-password',
    });
  });

  it("TWO_FACTOR_AUTH (authenticator/TOTP): rejects a DIFFERENT logged-in account's valid TOTP", async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [],
      derivedRecipientActionAuth: [DocumentAuth.TWO_FACTOR_AUTH],
    });
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });
    verifyTwoFactorAuthenticationTokenMock.mockResolvedValue(true);

    const result = await isRecipientAuthorized({
      type: 'ACTION',
      documentAuthOptions: null,
      recipient,
      userId: HOST_USER_ID,
      authOptions: { type: DocumentAuth.TWO_FACTOR_AUTH, token: '123456', method: 'authenticator' },
    });

    expect(result).toBe(false);
    expect(verifyTwoFactorAuthenticationTokenMock).not.toHaveBeenCalled();
  });

  it('TWO_FACTOR_AUTH email method: unaffected by the account-binding fix (already recipient-email-bound)', async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [DocumentAuth.TWO_FACTOR_AUTH],
      derivedRecipientActionAuth: [],
    });
    validateTwoFactorTokenFromEmailMock.mockResolvedValue(true);

    const result = await isRecipientAuthorized({
      type: 'ACCESS_2FA',
      documentAuthOptions: null,
      recipient,
      userId: HOST_USER_ID,
      authOptions: { type: DocumentAuth.TWO_FACTOR_AUTH, token: '123456', method: 'email' },
    });

    expect(result).toBe(true);
    expect(validateTwoFactorTokenFromEmailMock).toHaveBeenCalledWith({
      envelopeId: recipient.envelopeId,
      email: recipient.email,
      code: '123456',
      window: 10,
    });
    expect(userFindFirstMock).not.toHaveBeenCalled();
  });

  it("ACCOUNT: unaffected by the fix — still requires the recipient's own account (regression)", async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [],
      derivedRecipientActionAuth: [DocumentAuth.ACCOUNT],
    });
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });

    const asHost = await isRecipientAuthorized({
      type: 'ACTION',
      documentAuthOptions: null,
      recipient,
      userId: HOST_USER_ID,
      authOptions: { type: DocumentAuth.ACCOUNT },
    });

    expect(asHost).toBe(false);

    const asRecipient = await isRecipientAuthorized({
      type: 'ACTION',
      documentAuthOptions: null,
      recipient,
      userId: RECIPIENT_USER_ID,
      authOptions: { type: DocumentAuth.ACCOUNT },
    });

    expect(asRecipient).toBe(true);
  });

  it('PASSWORD: returns false (not a throw) when no user exists for the recipient email at all', async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [],
      derivedRecipientActionAuth: [DocumentAuth.PASSWORD],
    });
    userFindFirstMock.mockResolvedValue(null);

    const result = await isRecipientAuthorized({
      type: 'ACTION',
      documentAuthOptions: null,
      recipient,
      userId: HOST_USER_ID,
      authOptions: { type: DocumentAuth.PASSWORD, password: 'anything' },
    });

    expect(result).toBe(false);
    expect(verifyPasswordMock).not.toHaveBeenCalled();
  });

  it('ACCOUNT: a blank-email recipient never matches a user, even one whose own email is blank (DEV-21710)', async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [DocumentAuth.ACCOUNT],
      derivedRecipientActionAuth: [],
    });
    userFindFirstMock.mockResolvedValue({ id: RECIPIENT_USER_ID });

    for (const email of ['', '  ']) {
      await expect(
        isRecipientAuthorized({
          type: 'ACCESS',
          documentAuthOptions: null,
          recipient: { ...recipient, email },
          userId: RECIPIENT_USER_ID,
        }),
      ).resolves.toBe(false);
    }
  });
});

describe('isRecipientAuthorized SMS_CODE access auth (DEV-21702)', () => {
  beforeEach(() => {
    validateTwoFactorTokenFromEmailMock.mockReset();
    userFindFirstMock.mockReset();
    extractDocumentAuthMethodsMock.mockReset();
    hasTextCodePassMock.mockReset();
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [DocumentAuth.SMS_CODE],
      derivedRecipientActionAuth: [],
    });
  });

  it.each([
    'ACCESS',
    'ACCESS_2FA',
  ] as const)('%s: refuses without the pass, whatever auth options the client sends', async (type) => {
    hasTextCodePassMock.mockReturnValue(false);

    for (const authOptions of [undefined, { type: DocumentAuth.SMS_CODE }, { type: DocumentAuth.ACCOUNT }] as const) {
      await expect(
        isRecipientAuthorized({ type, documentAuthOptions: null, recipient, userId: RECIPIENT_USER_ID, authOptions }),
      ).resolves.toBe(false);
    }

    expect(hasTextCodePassMock).toHaveBeenCalledWith(recipient);
  });

  it("ACCESS: allows the request that carries this recipient's pass", async () => {
    hasTextCodePassMock.mockReturnValue(true);

    await expect(isRecipientAuthorized({ type: 'ACCESS', documentAuthOptions: null, recipient })).resolves.toBe(true);
  });

  it('needs no email and no account', async () => {
    hasTextCodePassMock.mockReturnValue(true);

    await expect(
      isRecipientAuthorized({ type: 'ACCESS', documentAuthOptions: null, recipient: { ...recipient, email: '' } }),
    ).resolves.toBe(true);
    expect(userFindFirstMock).not.toHaveBeenCalled();
  });

  it('SMS_CODE with the 2FA email: the pass alone does not satisfy ACCESS_2FA, the email code is still checked', async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [DocumentAuth.SMS_CODE, DocumentAuth.TWO_FACTOR_AUTH],
      derivedRecipientActionAuth: [],
    });
    hasTextCodePassMock.mockReturnValue(true);
    validateTwoFactorTokenFromEmailMock.mockResolvedValue(false);

    await expect(
      isRecipientAuthorized({
        type: 'ACCESS_2FA',
        documentAuthOptions: null,
        recipient,
        authOptions: { type: DocumentAuth.TWO_FACTOR_AUTH, token: '000000', method: 'email' },
      }),
    ).resolves.toBe(false);
    expect(validateTwoFactorTokenFromEmailMock).toHaveBeenCalled();

    validateTwoFactorTokenFromEmailMock.mockResolvedValue(true);

    await expect(
      isRecipientAuthorized({
        type: 'ACCESS_2FA',
        documentAuthOptions: null,
        recipient,
        authOptions: { type: DocumentAuth.TWO_FACTOR_AUTH, token: '123456', method: 'email' },
      }),
    ).resolves.toBe(true);
  });

  it('SMS_CODE with the 2FA email: a valid email code without the pass is refused', async () => {
    extractDocumentAuthMethodsMock.mockReturnValue({
      derivedRecipientAccessAuth: [DocumentAuth.SMS_CODE, DocumentAuth.TWO_FACTOR_AUTH],
      derivedRecipientActionAuth: [],
    });
    hasTextCodePassMock.mockReturnValue(false);
    validateTwoFactorTokenFromEmailMock.mockResolvedValue(true);

    await expect(
      isRecipientAuthorized({
        type: 'ACCESS_2FA',
        documentAuthOptions: null,
        recipient,
        authOptions: { type: DocumentAuth.TWO_FACTOR_AUTH, token: '123456', method: 'email' },
      }),
    ).resolves.toBe(false);
  });
});
