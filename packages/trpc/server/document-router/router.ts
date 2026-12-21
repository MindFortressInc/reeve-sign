import { router } from '../trpc';
import { accessAuthConfirmTextCodeRoute } from './access-auth-confirm-text-code';
import { accessAuthRequest2FAEmailRoute } from './access-auth-request-2fa-email';
import { accessAuthRequestTextCodeRoute } from './access-auth-request-text-code';
import { createAttachmentRoute } from './attachment/create-attachment';
import { deleteAttachmentRoute } from './attachment/delete-attachment';
import { findAttachmentsRoute } from './attachment/find-attachments';
import { updateAttachmentRoute } from './attachment/update-attachment';
import { createDocumentRoute } from './create-document';
import { createDocumentTemporaryRoute } from './create-document-temporary';
import { deleteDocumentRoute } from './delete-document';
import { distributeDocumentRoute } from './distribute-document';
import { downloadDocumentRoute } from './download-document';
import { downloadDocumentAuditLogsRoute } from './download-document-audit-logs';
import { downloadDocumentBetaRoute } from './download-document-beta';
import { downloadDocumentCertificateRoute } from './download-document-certificate';
import { duplicateDocumentRoute } from './duplicate-document';
import { findDocumentAuditLogsRoute } from './find-document-audit-logs';
import { findDocumentsRoute } from './find-documents';
import { findDocumentsInternalRoute } from './find-documents-internal';
import { findInboxRoute } from './find-inbox';
import { getDocumentRoute } from './get-document';
import { getDocumentByTokenRoute } from './get-document-by-token';
import { getDocumentsByIdsRoute } from './get-documents-by-ids';
import { getInboxCountRoute } from './get-inbox-count';
import { redistributeDocumentRoute } from './redistribute-document';
import { searchDocumentRoute } from './search-document';
import { shareDocumentRoute } from './share-document';
import { updateDocumentRoute } from './update-document';

/**
 * Note: The order of the routes is important for public API routes. GET
 * /document/attachment must appear before GET /document/{documentId}, or the
 * param route catches it. Guarded by
 * `apps/remix/server/trpc/openapi-route-shadowing.test.ts`.
 */
export const documentRouter = router({
  attachment: {
    create: createAttachmentRoute,
    update: updateAttachmentRoute,
    delete: deleteAttachmentRoute,
    find: findAttachmentsRoute,
  },
  get: getDocumentRoute,
  getMany: getDocumentsByIdsRoute,
  find: findDocumentsRoute,
  create: createDocumentRoute,
  update: updateDocumentRoute,
  delete: deleteDocumentRoute,
  duplicate: duplicateDocumentRoute,
  downloadCertificate: downloadDocumentCertificateRoute,
  distribute: distributeDocumentRoute,
  redistribute: redistributeDocumentRoute,
  search: searchDocumentRoute,
  share: shareDocumentRoute,

  download: downloadDocumentRoute,

  // Deprecated endpoints which need to be removed in the future.
  downloadBeta: downloadDocumentBetaRoute,
  createDocumentTemporary: createDocumentTemporaryRoute,

  // Internal document routes for custom frontend requests.
  getDocumentByToken: getDocumentByTokenRoute,
  findDocumentsInternal: findDocumentsInternalRoute,

  accessAuth: router({
    request2FAEmail: accessAuthRequest2FAEmailRoute,
    requestTextCode: accessAuthRequestTextCodeRoute,
    confirmTextCode: accessAuthConfirmTextCodeRoute,
  }),

  auditLog: {
    find: findDocumentAuditLogsRoute,
    download: downloadDocumentAuditLogsRoute,
  },
  inbox: router({
    find: findInboxRoute,
    getCount: getInboxCountRoute,
  }),
});
