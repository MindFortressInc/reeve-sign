import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const TRANSLATIONS_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../translations');

const locales = readdirSync(TRANSLATIONS_PATH, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const readCatalog = (locale: string) => readFileSync(resolve(TRANSLATIONS_PATH, locale, 'web.po'), 'utf8');

// Joins the quoted lines of a PO string, leaving its escapes as written.
const joinPoString = (lines: string) => lines.replace(/^"|"$|"\n"/g, '');

describe.each(locales)('%s translation catalog', (locale) => {
  it('contains no control characters', () => {
    const corruptedLines = readCatalog(locale)
      .split('\n')
      .filter((line) => /\p{Cc}/u.test(line));

    expect(corruptedLines).toEqual([]);
  });

  it('ends each translation with a newline only when its source does', () => {
    const entries = [...readCatalog(locale).matchAll(/^msgid (".*"(?:\n".*")*)\nmsgstr (".*"(?:\n".*")*)/gm)].map(
      ([, msgid, msgstr]) => ({ msgid: joinPoString(msgid), msgstr: joinPoString(msgstr) }),
    );

    // A newline has an odd-length run of backslashes before the final n.
    const trailingNewline = /(?:^|[^\\])(?:\\\\)*\\n$/;
    const mismatchedEntries = entries.filter(
      ({ msgid, msgstr }) => msgid && msgstr && trailingNewline.test(msgid) !== trailingNewline.test(msgstr),
    );

    expect(entries.length).toBeGreaterThan(0);
    expect(mismatchedEntries).toEqual([]);
  });
});
