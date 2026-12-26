import { z } from 'zod';

import { APP_DOCUMENT_UPLOAD_SIZE_LIMIT } from '../constants/app';
import { megabytesToBytes } from '../universal/unit-convertions';
import { isValidRedirectUrl } from '../utils/is-valid-redirect-url';

/**
 * Note this allows empty strings.
 */
export const ZUrlSchema = z
  .string()
  .refine((value) => value === undefined || value === '' || isValidRedirectUrl(value), {
    message: 'Please enter a valid URL, make sure you include http:// or https:// part of the url.',
  });

/**
 * The declared size of a PDF that will be PUT to a presigned upload URL. Pass it
 * to `getPresignPostUrl` as `contentLength` so the URL is bound to it.
 */
export const ZPresignedUploadFileSizeSchema = z
  .number()
  .int()
  .positive()
  .max(megabytesToBytes(APP_DOCUMENT_UPLOAD_SIZE_LIMIT), {
    message: `File cannot be larger than ${APP_DOCUMENT_UPLOAD_SIZE_LIMIT}MB`,
  })
  .describe(
    'The exact size of the PDF in bytes. If provided, the upload URL only accepts a file of this size and expires after 10 minutes instead of 1 hour.',
  );
