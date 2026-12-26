import type { Envelope, Recipient } from '@prisma/client';

import type {
  TDocumentAuthOptions,
  TRecipientAccessAuthTypes,
  TRecipientActionAuthTypes,
  TRecipientAuthOptions,
} from '../types/document-auth';
import { DocumentAuth, ZDocumentAuthOptionsSchema, ZRecipientAuthOptionsSchema } from '../types/document-auth';

type ExtractDocumentAuthMethodsOptions = {
  documentAuth: Envelope['authOptions'];
  recipientAuth?: Recipient['authOptions'];
};

/**
 * Parses and extracts the document and recipient authentication values.
 *
 * Will combine the recipient and document auth values to derive the final
 * auth values for a recipient if possible.
 */
export const extractDocumentAuthMethods = ({ documentAuth, recipientAuth }: ExtractDocumentAuthMethodsOptions) => {
  const documentAuthOption = ZDocumentAuthOptionsSchema.parse(documentAuth);
  const recipientAuthOption = ZRecipientAuthOptionsSchema.parse(recipientAuth);

  const derivedRecipientAccessAuth: TRecipientAccessAuthTypes[] =
    recipientAuthOption.accessAuth.length > 0 ? recipientAuthOption.accessAuth : documentAuthOption.globalAccessAuth;

  const derivedRecipientActionAuth: TRecipientActionAuthTypes[] =
    recipientAuthOption.actionAuth.length > 0 ? recipientAuthOption.actionAuth : documentAuthOption.globalActionAuth;

  const recipientAccessAuthRequired = derivedRecipientAccessAuth.length > 0;

  const recipientActionAuthRequired =
    derivedRecipientActionAuth.length > 0 && !derivedRecipientActionAuth.includes(DocumentAuth.EXPLICIT_NONE);

  return {
    derivedRecipientAccessAuth,
    derivedRecipientActionAuth,
    recipientAccessAuthRequired,
    recipientActionAuthRequired,
    documentAuthOption,
    recipientAuthOption,
  };
};

/**
 * Whether a recipient's auth needs an email to work. Every method does except
 * DEV-21702's text code, which reaches the phone Reeve stored for them.
 */
export const isRecipientEmailRequiredForAuth = (options: ExtractDocumentAuthMethodsOptions) => {
  const { derivedRecipientAccessAuth, recipientActionAuthRequired } = extractDocumentAuthMethods(options);

  return recipientActionAuthRequired || derivedRecipientAccessAuth.some((method) => method !== DocumentAuth.SMS_CODE);
};

/**
 * DEV-23388: whether a direct link needs a signed-in visitor, because the
 * template or its direct recipient requires an account. That recipient is a
 * placeholder until somebody submits, so any account will do.
 */
export const isDirectLinkAccountRequired = (options: ExtractDocumentAuthMethodsOptions) => {
  const { documentAuthOption, recipientAuthOption } = extractDocumentAuthMethods(options);

  return (
    documentAuthOption.globalAccessAuth.includes(DocumentAuth.ACCOUNT) ||
    recipientAuthOption.accessAuth.includes(DocumentAuth.ACCOUNT)
  );
};

/**
 * Create document auth options in a type safe way.
 */
export const createDocumentAuthOptions = (options: TDocumentAuthOptions): TDocumentAuthOptions => {
  return {
    globalAccessAuth: options?.globalAccessAuth ?? [],
    globalActionAuth: options?.globalActionAuth ?? [],
  };
};

/**
 * Create recipient auth options in a type safe way.
 */
export const createRecipientAuthOptions = (options: TRecipientAuthOptions): TRecipientAuthOptions => {
  return {
    accessAuth: options?.accessAuth ?? [],
    actionAuth: options?.actionAuth ?? [],
  };
};
