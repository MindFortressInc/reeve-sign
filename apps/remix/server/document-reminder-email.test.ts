import { i18n } from '@lingui/core';
import { RecipientRole } from '@prisma/client';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';

// DEV-22603: a signer who filled in every field but never finished is told that
// one step is left, not asked to sign from scratch.

const renderReminder = async (props: { role?: RecipientRole; isAwaitingCompletion?: boolean }) => {
  const { renderWithI18N } = await import('@documenso/email/render');
  const { DocumentReminderEmailTemplate } = await import('@documenso/email/templates/document-reminder');

  i18n.load('en', {});
  i18n.activate('en');

  const text = await renderWithI18N(
    createElement(DocumentReminderEmailTemplate, {
      recipientName: 'Ada',
      documentName: 'Lease 59',
      signDocumentLink: 'https://example.com/sign/token',
      role: RecipientRole.SIGNER,
      ...props,
    }),
    { i18n, plainText: true },
  );

  return text.replace(/\s+/g, ' ');
};

describe('document reminder email', () => {
  it('tells a signer who filled in everything how to finish', async () => {
    const text = await renderReminder({ isAwaitingCompletion: true });

    expect(text).toContain('press Complete and confirm');
    expect(text).toContain('Finish Document');
    expect(text).not.toContain('Continue by signing the document');
  });

  it('names the approver button', async () => {
    const text = await renderReminder({ role: RecipientRole.APPROVER, isAwaitingCompletion: true });

    expect(text).toContain('press Approve and confirm');
  });

  it('keeps the usual wording for everyone else', async () => {
    const text = await renderReminder({});

    expect(text).toContain('Continue by signing the document');
    expect(text).not.toContain('Finish Document');
  });
});
