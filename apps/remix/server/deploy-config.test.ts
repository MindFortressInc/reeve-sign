import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// DEV-5838: `deploy/compose.yml` and `deploy/nginx/sign.meetreeve.com.conf`
// are byte-faithful copies of the two production runtime-config files that,
// before this PR, existed in NO git repository at all -- only on the box,
// at /home/ubuntu/reeve-sign/compose.yml and
// /etc/nginx/sites-available/sign-meetreeve. See deploy/README.md for the
// full repo -> box mapping and how a human re-verifies live parity
// (deploy/check-drift.sh) -- that script needs SSH access to the box, which
// CI does not have, so this test asserts the shape of the *committed*
// copies instead: that they preserve the load-bearing invariants called
// out in the ticket, and that no future hand-edit slips a literal secret
// value into either file.
//
// Do not "fix" anything this test flags as a pre-existing gap (e.g. the
// tag-not-digest image pin) -- that is deliberate scope, documented in
// deploy/README.md's "Known pre-existing gaps" section.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const COMPOSE_PATH = resolve(REPO_ROOT, 'deploy/compose.yml');
const NGINX_PATH = resolve(REPO_ROOT, 'deploy/nginx/sign.meetreeve.com.conf');

const compose = readFileSync(COMPOSE_PATH, 'utf8');
const nginx = readFileSync(NGINX_PATH, 'utf8');

// Compose-style `${VAR}` references resolved with non-secret placeholders,
// so the *resulting* document (what compose would actually materialize)
// can be parsed and structurally validated in CI -- not just the raw text.
//
// DEV-7617/DEV-9828: compose's interpolation grammar is wider than the bare
// `${VAR}` form -- it also supports `${VAR:?err}` / `${VAR?err}` (required,
// error if unset/empty), `${VAR:-default}` / `${VAR-default}` (default if
// unset/empty), and `${VAR:+alt}` / `${VAR+alt}` (alternative value,
// substituted only when VAR IS set -- see docs.docker.com's Compose file
// interpolation reference). `deploy/compose.yml` started using the `:?` form
// (DEV-8976) and a resolver that only matched bare `${VAR}` left those refs
// unresolved, which both broke the YAML-parse assertion below (`${` still
// present) and made the secret-literal check flag the interpolation ref
// itself as a "literal" value. `resolveInterpolationRefs`/`isInterpolationRef`
// below are the single source of truth for this grammar -- reused by the
// secret-literal allowlist and by the dedicated per-form fixture tests, so a
// future regression to any one form (or an omitted one, e.g. `+`/`:+`) fails
// loudly in one place.
//
// CR PR #50 (minor, x2): variable names are case-sensitive in Compose and
// are not restricted to uppercase (docs.docker.com's interpolation reference
// gives `[_a-zA-Z][_a-zA-Z0-9]*`), so `VAR_NAME` accepts lower/mixed case and
// requires a letter/underscore first character -- `${9VAR}` is not a valid
// Compose reference and must be left untouched, not rewritten to
// `placeholder-9VAR`. Compose interpolation also nests to arbitrary depth
// (e.g. `${VAR:-${OTHER:-${THIRD}}}`, per the same reference); a single
// non-recursive regex can only special-case a fixed number of nesting
// levels (the prior version handled exactly one, so a second level of
// nesting -- e.g. VAR/OTHER/THIRD -- still left a dangling `${` behind), so
// resolution below walks the string tracking brace depth instead, which
// resolves any depth of nesting correctly.
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

// Finds the `${...}` starting at `text[start]` (which must be `$`) via
// brace-depth counting and returns the index just past its matching `}`,
// or -1 if `text[start]` isn't `${` or the braces never balance.
function matchInterpolationEnd(text: string, start: number): number {
  if (text[start] !== '$' || text[start + 1] !== '{') {
    return -1;
  }
  let depth = 1;
  let i = start + 2;
  while (i < text.length && depth > 0) {
    if (text[i] === '{') {
      depth += 1;
    } else if (text[i] === '}') {
      depth -= 1;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

// True iff `ref` (the full `${...}` span, braces included) uses one of
// Compose's supported trailing forms: bare `${VAR}`, `${VAR:?err}`/
// `${VAR?err}` (required), `${VAR:-default}`/`${VAR-default}` (default), or
// `${VAR:+alt}`/`${VAR+alt}` (alternative) -- unlike `isInterpolationRef`
// below, this does NOT require the default/alternative branch to itself be
// literal-free, since compose resolves a literal default/alternative just
// as validly as a nested ref; it only asks "is this syntax compose would
// actually interpolate at all".
//
// CR PR #50 (major): `resolveInterpolationRefs` used to accept any body
// that merely *started with* a valid variable name (via the non-anchored
// `VAR_NAME.match()`), so `${VAR/foo}` -- trailing syntax Compose does not
// support and `isInterpolationRef` already rejects -- was rewritten to
// `placeholder-VAR`, silently dropping the unsupported `/foo` suffix and
// letting a malformed reference masquerade as resolved.
function hasSupportedInterpolationSyntax(ref: string): boolean {
  const end = matchInterpolationEnd(ref, 0);
  if (end !== ref.length) {
    return false;
  }
  const inner = ref.slice(2, end - 1);
  const nameMatch = inner.match(VAR_NAME);
  if (!nameMatch) {
    return false;
  }
  const rest = inner.slice(nameMatch[0].length);
  return rest === '' || /^(:\?|\?|:-|-|:\+|\+)/.test(rest);
}

// Replaces every top-level `${...}` reference in `text` with
// `placeholder-<name>`, resolving nested references (of any depth) along
// the way since they fall inside the outer reference's span. A `${...}`
// whose name doesn't match Compose's grammar (e.g. digit-leading `${9VAR}`),
// or whose trailing syntax Compose doesn't support (e.g. `${VAR/foo}`), is
// left untouched, matching real Compose's literal-string fallback.
function resolveInterpolationRefs(text: string, placeholderFor = (name: string) => `placeholder-${name}`): string {
  let result = '';
  let i = 0;
  while (i < text.length) {
    const end = matchInterpolationEnd(text, i);
    const nameMatch = end === -1 ? null : text.slice(i + 2, end - 1).match(VAR_NAME);
    if (nameMatch && hasSupportedInterpolationSyntax(text.slice(i, end))) {
      result += placeholderFor(nameMatch[0]);
      i = end;
    } else {
      result += text[i];
      i += 1;
    }
  }
  return result;
}

// True iff `value` (already trimmed) is, in its entirety, exactly one
// `${...}` reference (which may itself nest to any depth) with a
// Compose-valid variable name -- not a literal, and not a ref with trailing
// text after its closing `}`.
//
// CR PR #50 (major): a naive `VAR_NAME.test(inner)` only checks that `inner`
// *starts with* a valid variable name -- since `VAR_NAME` isn't end-anchored,
// `${DATABASE_PASSWORD:-hard-coded-secret}` matched too, because
// "DATABASE_PASSWORD" is a valid prefix of "DATABASE_PASSWORD:-hard-coded-secret".
// That let the secret-literal check below treat the whole thing as a "pure
// ref" and skip it, even though the `:-`/`-` (default) and `:+`/`+`
// (alternative) modifiers each carry a VALUE that compose substitutes in
// place of the variable -- so a secret-shaped name with a hard-coded
// literal there is exactly the leak the check exists to catch. The `:?`/`?`
// (required) modifiers only carry an error MESSAGE, never a substituted
// value -- but that message is still committed text (DEV-10401), so it is
// screened for a credential-shaped token below.
function isInterpolationRef(value: string): boolean {
  const end = matchInterpolationEnd(value, 0);
  if (end !== value.length) {
    return false;
  }
  const inner = value.slice(2, end - 1);
  const nameMatch = inner.match(VAR_NAME);
  if (!nameMatch) {
    return false;
  }
  const rest = inner.slice(nameMatch[0].length);
  if (rest === '') {
    // Bare `${VAR}`.
    return true;
  }
  const required = rest.match(/^:?\?/);
  if (required) {
    // `${VAR:?err}` / `${VAR?err}`. Deliberately narrow: only a letter next to a
    // digit (`hunter2`) marks the message as credential-like, so plain-word
    // messages and spaced numbers ("port 465") stay valid.
    return !/[A-Za-z][0-9]|[0-9][A-Za-z]/.test(rest.slice(required[0].length));
  }
  const modifierMatch = rest.match(/^(:-|-|:\+|\+)/);
  if (!modifierMatch) {
    // Unrecognized trailing content -- not a pure ref.
    return false;
  }
  const branch = rest.slice(modifierMatch[0].length);
  // The default/alternative branch is only safe if it is itself nothing but
  // a nested interpolation ref -- any literal text in it means this
  // assignment can resolve to a hard-coded value.
  return branch !== '' && isInterpolationRef(branch);
}

// Shared by the real `deploy/compose.yml` secret-literal check below and by
// its regression tests, so the detection logic (what counts as a
// "secret-shaped name" and how compose environment entries are read) is
// defined exactly once.
const SECRET_SHAPED_NAME =
  /(SECRET|PASSWORD|PASSPHRASE|TOKEN|API_KEY|DSN|ACCESS_KEY|ENCRYPTION|CREDENTIAL|(?:DATABASE|REDIS|SMTP)_URL$|_KEY$)/;

function hasJsonClosingPunctuation(text: string, tail: string): boolean {
  if (!/^"[}\]]+[},\]]*(?:\s|$)/.test(tail)) {
    return false;
  }
  try {
    // Zero is valid both inside a JSON string and as a standalone value.
    JSON.parse(resolveInterpolationRefs(text, () => '0'));
    return true;
  } catch {
    return false;
  }
}

// Names of the secret-shaped `NAME=value` / `NAME: value` assignments written
// inside `text` (an env file under `configs.*.content`, a script under
// `command`) whose value is anything but one interpolation ref. Matches
// anywhere but inside a `$NAME` / `${NAME...}` ref, not only at a line start: a
// folded (`>`) or plain multi-line string has lost its line breaks once parsed.
function findEmbeddedSecretNames(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/(?<![\w${])([A-Z][A-Z0-9_]*)["']?[ \t]*[:=][ \t]*(["']?)(?=\S)/g)) {
    const rest = text.slice(match.index + match[0].length);
    const end = matchInterpolationEnd(rest, 0);
    const tail = rest.slice(end);
    // Only closing punctuation may follow the ref, as in `"NAME": "${NAME}",`,
    // and a quoted value must close right there. Braces and brackets are
    // separators after a closed JSON string.
    const isClosed =
      tail.startsWith(match[2]) && (/^["',;]*(?:\s|$)/.test(tail) || hasJsonClosingPunctuation(text, tail));
    const isRef = end !== -1 && isInterpolationRef(rest.slice(0, end)) && isClosed;
    if (SECRET_SHAPED_NAME.test(match[1]) && !isRef) {
      names.push(match[1]);
    }
  }
  return names;
}

// Recognize a shell invocation with only options before its inline script.
// Each list item is already an argument, including any spaces it contains.
function isShellScriptArgument(prefix: unknown[]): boolean {
  const [first] = prefix;
  const wrapper = typeof first === 'string' ? first.match(/^(?:\S*\/)?(tini|dumb-init|env)$/)?.[1] : undefined;
  let shellIndex = 0;
  if (wrapper) {
    const flags = wrapper === 'env' ? /^(?:-i|--ignore-environment)$/ : wrapper === 'tini' ? /^-[gsvw]+$/ : /^-[cv]+$/;
    const afterFlags = prefix.slice(1).findIndex((arg) => typeof arg !== 'string' || !flags.test(arg));
    shellIndex = afterFlags === -1 ? prefix.length : afterFlags + 1;
    if (prefix[shellIndex] === '--') {
      shellIndex += 1;
    }
    if (wrapper === 'env') {
      for (const arg of prefix.slice(shellIndex)) {
        if (typeof arg !== 'string' || !arg.includes('=')) {
          break;
        }
        shellIndex += 1;
      }
    }
  }
  const executable = prefix[shellIndex];
  if (typeof executable !== 'string' || !/^(?:\S*\/)?(?:ba|da|a|k|z)?sh$/.test(executable)) {
    return false;
  }

  const options = prefix.slice(shellIndex + 1);
  let hasCommandFlag = false;
  for (let index = 0; index < options.length; index++) {
    const option = options[index];
    if (option === '--' || option === '-') {
      return hasCommandFlag && index === options.length - 1;
    }
    if (typeof option !== 'string' || !/^(?:[+-][A-Za-z]+|--(?:login|noprofile|norc|posix|restricted))$/.test(option)) {
      return false;
    }
    hasCommandFlag ||= /^-[A-Za-z]*c/.test(option);
    if (/^[+-][A-Za-z]*[oO]/.test(option)) {
      const optionName = options[index + 1];
      if (typeof optionName !== 'string' || !/^\w+$/.test(optionName)) {
        return false;
      }
      index += 1;
    }
  }
  return hasCommandFlag;
}

function readEntrypointArgs(entrypoint: unknown): unknown[] {
  if (typeof entrypoint !== 'string') {
    return Array.isArray(entrypoint) ? entrypoint : [];
  }
  const words = entrypoint.match(/(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? [];
  return words.map((word) =>
    word.replace(
      /"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)/g,
      (_, doubleQuoted, singleQuoted, escaped) =>
        doubleQuoted?.replace(/\\(["\\$`])/g, '$1') ?? singleQuoted ?? escaped,
    ),
  );
}

// DEV-10401: parses the RAW compose text, not `resolvedCompose` -- placeholder
// resolution erases the `:?` messages and `:-` defaults this check must see --
// so quoted, next-line and block (`|`/`>`) values are read as compose reads
// them. Every mapping and list is walked, not just `environment:`, so
// `build.args`, `x-` anchors and `<<` merges stay covered as they were by the
// old line scan. Reports each offender's path, never its value.
function findSecretLiteralOffenders(composeText: string): string[] {
  const offenders: string[] = [];
  const visit = (node: unknown, path: string, entrypoint?: unknown): void => {
    if (typeof node !== 'object' || node === null) {
      return;
    }
    const isEnvList = Array.isArray(node) && /(?:^|\.)(?:environment|args)\.$/.test(path);
    const isCommandList = Array.isArray(node) && /(?:^|\.)(?:command|entrypoint)\.$/.test(path);
    const entrypointArgs = readEntrypointArgs(entrypoint);
    for (const [key, child] of Object.entries(node)) {
      // A command list's `NAME=value` item is one argument, spaces included,
      // unless it is a shell's script. Compose runs `entrypoint` + `command` as
      // one command line, so the shell may be named in either.
      const isAssignmentArg =
        isCommandList &&
        typeof child === 'string' &&
        /^[A-Z_][A-Z0-9_]*=/.test(child) &&
        !isShellScriptArgument([...entrypointArgs, ...node.slice(0, Number(key))]);
      // An env list's `NAME=value` item splits at its first `=`; a bare `NAME`
      // item (like a null mapping value) passes the host env through: no literal.
      const eq = (isEnvList || isAssignmentArg) && typeof child === 'string' ? child.indexOf('=') : -1;
      const name = eq === -1 ? key : String(child).slice(0, eq);
      const value: unknown = eq === -1 ? child : String(child).slice(eq + 1);
      // Only a plain mapping or list has entries to walk: a `!!binary`,
      // `!!timestamp` or `!!set` value is a JS object too, but a literal.
      if (Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]') {
        visit(value, `${path}${name}.`, name === 'command' && 'entrypoint' in node ? node.entrypoint : undefined);
      } else if (SECRET_SHAPED_NAME.test(name)) {
        if (
          value !== null &&
          (typeof value !== 'string' || !isInterpolationRef(isAssignmentArg ? value : value.trim()))
        ) {
          // A padded argument can look like an empty assignment. Report its index.
          offenders.push(path + (isAssignmentArg && (value === '' || value === '=') ? key : name));
        }
      } else if (typeof value === 'string') {
        offenders.push(...findEmbeddedSecretNames(value).map((embedded) => `${path}${key}.${embedded}`));
      }
    }
  };
  visit(parseYaml(composeText), '');
  return offenders;
}

const resolvedCompose = resolveInterpolationRefs(compose);

type ComposeDocument = {
  name?: string;
  services?: Record<
    string,
    {
      image?: string;
      ports?: string[];
      environment?: unknown;
      command?: string[];
      healthcheck?: { test?: string[] };
    }
  >;
};

const parseCompose = () => parseYaml(resolvedCompose) as ComposeDocument;

describe('deploy/compose.yml (repatriated from the box, DEV-5838)', () => {
  it('contains no tab characters (YAML forbids tabs for indentation)', () => {
    expect(compose).not.toMatch(/\t/);
  });

  it('parses as valid YAML once ${...} references are resolved with placeholders', () => {
    // CI has no docker binary, so `docker compose config` is out of reach;
    // a strict YAML parse of the placeholder-resolved document is the
    // CI-available validation, plus structural assertions on the result.
    const parsed = parseCompose();

    expect(parsed.name).toBe('reeve-sign');
    expect(parsed.services).toBeDefined();
    expect(Object.keys(parsed.services ?? {}).sort()).toEqual(['documenso', 'gotenberg']);

    const documenso = parsed.services?.documenso;
    expect(documenso?.image).toMatch(/^ghcr\.io\/mindfortressinc\/reeve-sign:sha-[0-9a-f]{6,}$/);
    expect(documenso?.ports).toEqual(['127.0.0.1:3000:3000']);

    // No unresolved `${...}` may survive placeholder resolution -- an
    // unresolved reference means a malformed interpolation the raw-text
    // checks below would silently skip.
    expect(resolvedCompose).not.toContain('${');
  });

  it('pins the reeve-sign image to a moving sha-<shortsha> tag', () => {
    // Tag, not @sha256 digest -- a known, documented gap (see
    // deploy/README.md), not something to silently "improve" here.
    expect(compose).toMatch(/image:\s*ghcr\.io\/mindfortressinc\/reeve-sign:sha-[0-9a-f]{6,}\s*$/m);
  });

  it('sets the AWS VPC DNS resolver so the RDS hostname resolves inside the VPC', () => {
    expect(compose).toMatch(/dns:\s*\n\s*-\s*169\.254\.169\.253/);
  });

  it('passes SENTRY_DSN and NEXT_PUBLIC_SENTRY_DSN through the explicit environment: block', () => {
    // DEV-2900 gotcha: Compose does not forward host env into a container
    // unless the var is named in an explicit `environment:` block.
    expect(compose).toMatch(/-\s*SENTRY_DSN=\$\{SENTRY_DSN\}/);
    expect(compose).toMatch(/-\s*NEXT_PUBLIC_SENTRY_DSN=\$\{NEXT_PUBLIC_SENTRY_DSN\}/);
  });

  it('passes the Reeve admin provisioning env through to documenso (DEV-12505)', () => {
    // Same DEV-2900 gotcha: without these lines the box .env never reaches the
    // container and /api/reeve-admin/* stays fail-closed (404) in prod.
    expect(compose).toMatch(/-\s*REEVE_SIGN_ADMIN_TOKEN=\$\{REEVE_SIGN_ADMIN_TOKEN\}/);
    expect(compose).toMatch(/-\s*REEVE_SIGN_SYSTEM_USER_EMAIL=\$\{REEVE_SIGN_SYSTEM_USER_EMAIL\}/);
  });

  it('passes the fair-use send admission env through to documenso (DEV-18278)', () => {
    // Same DEV-2900 gotcha: without these lines every send from a
    // Reeve-provisioned org fails closed in prod (admission unconfigured).
    expect(compose).toMatch(/-\s*REEVE_SIGN_ADMISSION_API_URL=\$\{REEVE_SIGN_ADMISSION_API_URL\}/);
    expect(compose).toMatch(/-\s*REEVE_SHARED_HMAC_SECRET=\$\{REEVE_SHARED_HMAC_SECRET\}/);
  });

  it('runs documenso with NODE_ENV=production (DEV-12257)', () => {
    // Unset NODE_ENV made tRPC include `stack` in every API error body and
    // Sentry report `environment: development`; deploy.toml declares it
    // `on_missing = "fail_boot"` for documenso.
    const { services } = parseCompose();
    expect(services?.documenso?.environment).toContain('NODE_ENV=production');
  });

  it('mounts cert.p12 read-only for document signing', () => {
    expect(compose).toContain('/home/ubuntu/reeve-sign/cert.p12:/opt/documenso/cert.p12:ro');
  });

  it('defines the gotenberg service with no host port mapping (compose-internal only)', () => {
    const gotenbergBlock = compose.slice(compose.indexOf('\n  gotenberg:'));
    expect(gotenbergBlock).not.toBe('');
    expect(gotenbergBlock).toContain('image: reeve-sign-gotenberg:8');
    expect(gotenbergBlock).not.toMatch(/^\s{2,4}ports:/m);
  });

  it('configures gotenberg with the required conversion flags', () => {
    // Assert against the parsed gotenberg service's own `command` list, not
    // the whole compose text, so a flag on some other service (or in a
    // comment) can never satisfy this test.
    const command = parseCompose().services?.gotenberg?.command;
    expect(command?.[0]).toBe('gotenberg');
    for (const flag of [
      '--api-enable-basic-auth',
      '--libreoffice-deny-private-ips',
      '--libreoffice-auto-start',
      '--libreoffice-start-timeout=300s',
      '--api-timeout=500s',
      '--pdfengines-disable-routes',
      '--webhook-disable',
    ]) {
      expect(command).toContain(flag);
    }
  });

  it('healthchecks gotenberg on /health', () => {
    const healthcheckTest = parseCompose().services?.gotenberg?.healthcheck?.test ?? [];
    expect(healthcheckTest).toContain('curl');
    expect(healthcheckTest).toContain('http://localhost:3000/health');
  });

  it('never assigns a secret-shaped env var name to a literal value -- only variable-interpolation refs', () => {
    // Automated form of the epic's hard security rule ("never commit a
    // secret VALUE"): every environment entry whose NAME looks like a secret
    // must use ${...} interpolation, never a literal. Catches a future
    // hand-edit that pastes a real DSN/token/password into this file.
    // `ENCRYPTION` and the standalone `_KEY` suffix catch encryption keys
    // (NEXT_PRIVATE_ENCRYPTION_KEY, NEXT_PRIVATE_ENCRYPTION_SECONDARY_KEY)
    // that the named-credential words alone would miss. The `_URL` suffixes
    // catch connection strings (DATABASE_URL/REDIS_URL/SMTP_URL) whose
    // literal values typically embed user:password credentials.
    const offenders = findSecretLiteralOffenders(compose);

    expect(offenders).toEqual([]);
  });

  it('flags a secret-shaped var whose compose modifier carries a literal (CR PR #50 major, DEV-10401)', () => {
    // Regression for the bug fixed in `isInterpolationRef` above: before the
    // fix, `isInterpolationRef('${DATABASE_PASSWORD:-hard-coded-secret}')`
    // returned `true` (a non-end-anchored `VAR_NAME.test()` only checked
    // that the ref's body *started with* a valid variable name), so the
    // real-compose check just above would have silently accepted a
    // secret-shaped var whose `:-`/`-`/`:+`/`+` modifier smuggled in a
    // literal default/alternative value instead of only ever referencing
    // another variable.
    expect(isInterpolationRef('${DATABASE_PASSWORD:-hard-coded-secret}')).toBe(false);
    expect(isInterpolationRef('${DATABASE_PASSWORD-hard-coded-secret}')).toBe(false);
    expect(isInterpolationRef('${DATABASE_PASSWORD:+hard-coded-secret}')).toBe(false);
    expect(isInterpolationRef('${DATABASE_PASSWORD+hard-coded-secret}')).toBe(false);
    // A default/alternative branch that is itself only a nested ref (no
    // literal text) is still a pure interpolation ref.
    expect(isInterpolationRef('${DATABASE_PASSWORD:-${OTHER_VAR}}')).toBe(true);

    // DEV-10401: a required (`:?`/`?`) message is never substituted, but it
    // is committed text, so a credential-shaped token in it is flagged while
    // ordinary required-variable messages still pass.
    const offenders = findSecretLiteralOffenders(
      [
        'services:',
        '  app:',
        '    environment:',
        '      - DATABASE_PASSWORD=${DATABASE_PASSWORD:-hard-coded-secret}',
        '      - API_TOKEN=${API_TOKEN:?set this, prod uses hunter2}',
        '      - SMTP_PASSWORD=${SMTP_PASSWORD?hunter2}',
        '      - NEXTAUTH_SECRET=${NEXTAUTH_SECRET:?NEXTAUTH_SECRET is required}',
        '      - SMTP_SECRET=${SMTP_SECRET?true for implicit-TLS port 465, false for STARTTLS port 587}',
      ].join('\n'),
    );
    expect(offenders).toEqual([
      'services.app.environment.DATABASE_PASSWORD',
      'services.app.environment.API_TOKEN',
      'services.app.environment.SMTP_PASSWORD',
    ]);
  });

  it('reads every YAML shape compose accepts for an environment entry, in list and mapping form (CR PR #50 major, DEV-10401)', () => {
    // A line regex missed quoted list items / quoted keys (CR PR #50) and
    // never saw a value on the line after its key or in a `|`/`>` block
    // (DEV-10401). Parsing the YAML reads all of them as compose does, and
    // the walk still reaches `x-` anchors, `<<` merges and `build.args`.
    const offenders = findSecretLiteralOffenders(
      [
        'x-env: &env',
        '  SHARED_TOKEN: hard-coded-secret',
        'services:',
        '  listed:',
        '    build:',
        '      args:',
        '        - BUILD_TOKEN=hard-coded-secret',
        '    environment:',
        '      - "DATABASE_PASSWORD=hard-coded-secret"',
        "      - 'API_TOKEN=hard-coded-secret'",
        '      - SMTP_PASSWORD=',
        '        hard-coded-secret',
        '      - |',
        '        REDIS_URL=redis://user:hard-coded-secret@host',
        '      - NEXTAUTH_SECRET',
        '      - OIDC_CLIENT_SECRET=',
        '        ${OIDC_CLIENT_SECRET}',
        '  mapped:',
        '    environment:',
        '      <<: *env',
        '      "DATABASE_PASSWORD": hard-coded-secret',
        "      'API_TOKEN': hard-coded-secret",
        '      SMTP_PASSWORD:',
        '        hard-coded-secret',
        '      SIGNING_PASSPHRASE: |',
        '        hard-coded-secret',
        '      ENCRYPTION_KEY: >',
        '        hard-coded-secret',
        '      HMAC_SECRET: 12345',
        '      NEXTAUTH_SECRET:',
        '      OIDC_CLIENT_SECRET:',
        '        ${OIDC_CLIENT_SECRET}',
        '      PORT: 3000',
      ].join('\n'),
    );
    expect(offenders).toEqual([
      'x-env.SHARED_TOKEN',
      'services.listed.build.args.BUILD_TOKEN',
      'services.listed.environment.DATABASE_PASSWORD',
      'services.listed.environment.API_TOKEN',
      'services.listed.environment.SMTP_PASSWORD',
      'services.listed.environment.REDIS_URL',
      'services.mapped.environment.<<.SHARED_TOKEN',
      'services.mapped.environment.DATABASE_PASSWORD',
      'services.mapped.environment.API_TOKEN',
      'services.mapped.environment.SMTP_PASSWORD',
      'services.mapped.environment.SIGNING_PASSPHRASE',
      'services.mapped.environment.ENCRYPTION_KEY',
      'services.mapped.environment.HMAC_SECRET',
    ]);
  });

  it('flags a secret-shaped key whose value carries an explicit YAML type tag (DEV-10401)', () => {
    // These tags parse to a Uint8Array / Date / Set, not to a mapping or list.
    const offenders = findSecretLiteralOffenders(
      [
        'services:',
        '  app:',
        '    environment:',
        '      API_TOKEN: !!binary aGFyZC1jb2RlZC1zZWNyZXQ=',
        '      SMTP_PASSWORD: !!timestamp 2026-12-25',
        '      SIGNING_PASSPHRASE: !!set { hard-coded-secret }',
      ].join('\n'),
    );
    expect(offenders).toEqual([
      'services.app.environment.API_TOKEN',
      'services.app.environment.SMTP_PASSWORD',
      'services.app.environment.SIGNING_PASSPHRASE',
    ]);
  });

  it('flags a secret assignment inside a string whose own key does not look secret (DEV-10401)', () => {
    const offenders = findSecretLiteralOffenders(
      [
        'configs:',
        '  app:',
        '    content: |',
        '      PORT=3000',
        '      API_TOKEN=hard-coded-secret',
        '      "SMTP_PASSWORD": "hard-coded-secret",',
        '      REDIS_URL=${REDIS_URL}hard-coded-secret',
        '      SIGNING_PASSPHRASE="${SIGNING_PASSPHRASE} hard-coded-secret"',
        '      NEXTAUTH_SECRET=${NEXTAUTH_SECRET}',
        '      "OIDC_CLIENT_SECRET": "${OIDC_CLIENT_SECRET}",',
        '      ENCRYPTION_KEY=',
        '      LOG_LEVEL=info',
        'services:',
        '  app:',
        // Folded: the parsed string has no line breaks left to split on.
        '    command: >',
        '      HMAC_SECRET=${HMAC_SECRET}',
        '      DATABASE_PASSWORD=hard-coded-secret',
        '      ./start.sh',
      ].join('\n'),
    );
    expect(offenders).toEqual([
      'configs.app.content.API_TOKEN',
      'configs.app.content.SMTP_PASSWORD',
      'configs.app.content.REDIS_URL',
      'configs.app.content.SIGNING_PASSPHRASE',
      'services.app.command.DATABASE_PASSWORD',
    ]);
  });

  it('reads a command list item as a script and never echoes its text (DEV-10401)', () => {
    const offenders = findSecretLiteralOffenders(
      [
        'services:',
        '  app:',
        '    command:',
        '      - |',
        '        curl -u user:hard-coded-secret https://example.com',
        '        API_TOKEN=hard-coded-secret ./start.sh',
        '      - |',
        '        export NEXTAUTH_SECRET=${NEXTAUTH_SECRET}',
        '        exec ./start.sh',
      ].join('\n'),
    );
    expect(offenders).toEqual(['services.app.command.0.API_TOKEN']);
  });

  it('reads a command or entrypoint list item that starts with NAME= as one argument (DEV-23156)', () => {
    const offenders = findSecretLiteralOffenders(
      [
        'services:',
        '  app:',
        '    entrypoint:',
        '      - env',
        '      - "API_TOKEN=${PREFIX} hard-coded-secret"',
        '      - SMTP_PASSWORD=${SMTP_PASSWORD}',
        '    command:',
        '      - "NEXT_PRIVATE_SIGNING_PASSPHRASE=${PREFIX} hunter2"',
        '      - "API_TOKEN= ${API_TOKEN}"',
        '      - "SMTP_PASSWORD=${SMTP_PASSWORD} "',
        '      - "_API_TOKEN=${PREFIX} hard-coded-secret"',
        '  script-file:',
        '    entrypoint: [/bin/sh, /docker-entrypoint.sh]',
        '    command: [app, -c, "API_TOKEN=${PREFIX} hard-coded-secret"]',
        '  ordinary-args:',
        '    entrypoint: [app]',
        '    command: [sh, -c, "API_TOKEN=${PREFIX} hard-coded-secret"]',
        '  script-args:',
        '    command: [sh, -c, ./start.sh, sh, -c, "API_TOKEN=${PREFIX} hard-coded-secret"]',
        '  one-arg:',
        '    command: [app, "sh -c", "API_TOKEN=${PREFIX} hard-coded-secret"]',
        '  after-options:',
        '    command: [sh, --, -c, "API_TOKEN=${PREFIX} hard-coded-secret"]',
        // Base64 padding, not a name: its text must not be reported.
        '  base64:',
        '    command: [app, "aGVsbG8TOKEN=="]',
        '  ambiguous-padding:',
        '    command: [app, "APITOKENAAA="]',
        // In a shell's script the text after the space is a command, not the value.
        '  script:',
        '    command: [bash, -euo, pipefail, -ce, "API_TOKEN=${API_TOKEN} ./start.sh"]',
        '  split-script:',
        '    entrypoint: [/bin/sh, -c]',
        '    command: ["API_TOKEN=${API_TOKEN} ./start.sh"]',
        '  scalar-entrypoint:',
        '    entrypoint: /bin/bash --noprofile -e',
        '    command: [-c, "API_TOKEN=${API_TOKEN} ./start.sh", label, "SMTP_PASSWORD=${PREFIX} hard-coded-secret"]',
        '  quoted-entrypoint:',
        `    entrypoint: '"/bin/sh" -c'`,
        '    command: ["API_TOKEN=${API_TOKEN} ./start.sh"]',
        '  options-after-c:',
        '    command: [sh, -c, -e, "API_TOKEN=${API_TOKEN} ./start.sh"]',
        '  wrapped-shell:',
        '    entrypoint: [tini, --]',
        '    command: [sh, -c, "API_TOKEN=${API_TOKEN} ./start.sh"]',
        '  wrapped-shell-with-option:',
        '    entrypoint: [tini, -g, --]',
        '    command: [sh, -c, "API_TOKEN=${API_TOKEN} ./start.sh"]',
        '  dumb-init-shell:',
        '    command: [dumb-init, -c, --, sh, -c, "API_TOKEN=${API_TOKEN} ./start.sh"]',
        '  env-shell:',
        '    command: [env, -i, PORT=3000, sh, -c, "API_TOKEN=${API_TOKEN} ./start.sh"]',
      ].join('\n'),
    );
    expect(offenders).toEqual([
      'services.app.entrypoint.API_TOKEN',
      'services.app.command.NEXT_PRIVATE_SIGNING_PASSPHRASE',
      'services.app.command.API_TOKEN',
      'services.app.command.SMTP_PASSWORD',
      'services.app.command._API_TOKEN',
      'services.script-file.command.API_TOKEN',
      'services.ordinary-args.command.API_TOKEN',
      'services.script-args.command.API_TOKEN',
      'services.one-arg.command.API_TOKEN',
      'services.after-options.command.API_TOKEN',
      'services.ambiguous-padding.command.1',
      'services.scalar-entrypoint.command.SMTP_PASSWORD',
    ]);
  });

  it('accepts a closing brace or bracket after a reference inside a string (DEV-23156)', () => {
    const offenders = findSecretLiteralOffenders(
      [
        'configs:',
        '  object:',
        '    content: |',
        '      {"API_TOKEN":"${API_TOKEN}"}',
        '  list:',
        '    content: |',
        '      ["API_TOKEN=${API_TOKEN}"]',
        // Valid JSON only once compose has filled in the number.
        '  template:',
        '    content: |',
        '      {"PORT":${PORT}, "API_TOKEN":"${API_TOKEN}"}',
        '  literal:',
        '    content: |',
        '      {"API_TOKEN":"${API_TOKEN}hard-coded-secret"}',
        '  dotenv:',
        '    content: API_TOKEN=${API_TOKEN}]',
        '  literal-list:',
        '    content: \'["API_TOKEN=${API_TOKEN}]"]\'',
        'services:',
        '  script:',
        '    command: >',
        '      API_TOKEN="${API_TOKEN}"] ./start.sh',
      ].join('\n'),
    );
    expect(offenders).toEqual([
      'configs.literal.content.API_TOKEN',
      'configs.dotenv.content.API_TOKEN',
      'configs.literal-list.content.API_TOKEN',
      'services.script.command.API_TOKEN',
    ]);
  });
});

describe('compose ${...} interpolation grammar (DEV-9828, folded into DEV-7617)', () => {
  // One fixture line per form the resolver above must handle, independent of
  // whatever forms `deploy/compose.yml` happens to use today -- so a future
  // narrowing of the interpolation grammar (e.g. back to bare `${VAR}` only,
  // or back to a fixed nesting depth) fails here immediately, rather than
  // silently, the next time someone adds a new form to the real compose
  // file.
  const resolve = (line: string) => resolveInterpolationRefs(line);

  it.each([
    ['bare reference', '${VAR}', 'VAR'],
    ['required, error on unset/empty (:?)', '${VAR:?VAR is required}', 'VAR'],
    ['required, error on unset only (?)', '${VAR?VAR is required}', 'VAR'],
    ['default if unset or empty (:-)', '${VAR:-default}', 'VAR'],
    ['default if unset only (-)', '${VAR-default}', 'VAR'],
    ['alternative value if set and non-empty (:+)', '${VAR:+alt}', 'VAR'],
    ['alternative value if set (+)', '${VAR+alt}', 'VAR'],
    // CR PR #50 (minor): lowercase/mixed-case names are valid Compose
    // variable names, not just the `deploy/compose.yml` convention of
    // all-caps.
    ['lowercase variable name', '${my_var}', 'my_var'],
    ['mixed-case variable name', '${My_Var}', 'My_Var'],
    // CR PR #50 (minor): Compose interpolation nests -- the default value
    // of an outer reference may itself be a `${...}` reference, to
    // arbitrary depth. A non-recursive regex can only special-case a fixed
    // number of nesting levels; brace-depth-aware resolution handles any
    // depth, so both a single level of nesting and the deeper
    // VAR/OTHER/THIRD case below must resolve fully, with no `${...}` left
    // behind.
    ['nested default value (recursive interpolation)', '${VAR:-${OTHER}}', 'VAR'],
    ['nested default-within-default', '${VAR:-${OTHER:-default}}', 'VAR'],
    ['nested default three levels deep', '${VAR:-${OTHER:-${THIRD}}}', 'VAR'],
  ])('resolves the %s form to a placeholder with no ${...} left behind', (_label, fixture, varName) => {
    const resolved = resolve(fixture);
    expect(resolved).toBe(`placeholder-${varName}`);
    expect(resolved).not.toContain('${');
  });

  // CR PR #50 (minor): Compose variable names must start with a letter or
  // underscore (`[_a-zA-Z][_a-zA-Z0-9]*`, per docs.docker.com's
  // interpolation reference) -- a digit-leading name like `${9VAR}` is not
  // a valid reference at all, so real Compose leaves it as a literal
  // string. The resolver must do the same, not rewrite it to
  // `placeholder-9VAR` -- doing so would let a malformed reference slip
  // past the YAML-parse and secret-literal checks above as if it had been
  // resolved.
  it('leaves a digit-leading name (not a valid Compose reference) untouched', () => {
    const resolved = resolve('${9VAR}');
    expect(resolved).toBe('${9VAR}');
  });

  // CR PR #50 (major): `resolveInterpolationRefs` used to accept any body
  // that merely *started with* a valid variable name, so `${VAR/foo}` --
  // trailing syntax Compose does not support, and which `isInterpolationRef`
  // already rejects -- was rewritten to `placeholder-VAR`, silently dropping
  // the unsupported `/foo` suffix. It must stay unresolved instead, matching
  // real Compose's literal-string fallback for unsupported syntax.
  it('leaves unsupported trailing syntax (e.g. ${VAR/foo}) unresolved, consistent with isInterpolationRef', () => {
    expect(isInterpolationRef('${VAR/foo}')).toBe(false);
    const resolved = resolve('${VAR/foo}');
    expect(resolved).toBe('${VAR/foo}');
  });
});

describe('deploy/nginx/sign.meetreeve.com.conf (repatriated from the box, DEV-5838)', () => {
  it('serves the sign.meetreeve.com vhost on 443 with the Certbot-managed cert paths', () => {
    expect(nginx).toContain('server_name sign.meetreeve.com;');
    expect(nginx).toContain('listen 443 ssl;');
    expect(nginx).toContain('ssl_certificate /etc/letsencrypt/live/sign.meetreeve.com/fullchain.pem;');
    expect(nginx).toContain('ssl_certificate_key /etc/letsencrypt/live/sign.meetreeve.com/privkey.pem;');
  });

  it('proxies to the app container on 127.0.0.1:3000', () => {
    expect(nginx).toContain('proxy_pass http://127.0.0.1:3000;');
  });

  it('redirects plain HTTP to HTTPS', () => {
    expect(nginx).toMatch(/return 301 https:\/\/\$host\$request_uri;/);
  });

  it('never embeds a literal credential (no inline user:pass@, Authorization/Bearer header, or key block)', () => {
    expect(nginx).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{10,}/);
    // A literal (non-variable) value on a proxy_set_header Authorization
    // line -- e.g. `proxy_set_header Authorization "Basic <creds>";` --
    // would be a credential baked into the vhost. `$`-prefixed values
    // (nginx variables) are fine and excluded via the negative lookahead.
    expect(nginx).not.toMatch(/^\s*proxy_set_header\s+Authorization\s+(?![^;]*\$)[^;]*\S[^;]*;/im);
    expect(nginx).not.toMatch(/:\/\/[^/\s]+:[^/\s@]+@/);
    expect(nginx).not.toMatch(/-----BEGIN/);
  });
});

// CI has no nginx binary, so these helpers evaluate the committed maps and
// log_format the way nginx does and return the access-log line it would write.
const NGINX_TOKEN = `"(?:[^"\\\\]|\\\\.)*"|[^\\s"]+`;
const nginxMaps = [...nginx.matchAll(/^map \$(\w+) \$(\w+) \{\n([\s\S]*?)^\}/gm)].map(([, source, target, body]) => ({
  source,
  target,
  entries: [...body.matchAll(new RegExp(`^\\s*(?!#)(${NGINX_TOKEN})\\s+(${NGINX_TOKEN});$`, 'gm'))].map(
    ([, key, value]) => ({ key: key.replace(/^"|"$/g, ''), value: value.replace(/^"|"$/g, '') }),
  ),
}));
const [, logFormatName = '', logFormatBody = ''] = nginx.match(/^log_format (\w+)((?:\s+'[^']*')+);/m) ?? [];
const logFormat = [...logFormatBody.matchAll(/'([^']*)'/g)].map(([, part]) => part).join('');

const interpolate = (template: string, vars: Record<string, string>) =>
  template.replace(/\$(\w+)/g, (_match, name: string) => vars[name] ?? '-');

// Exact keys win, then regexes in file order, then `default`.
const evaluateMap = ({ entries }: (typeof nginxMaps)[number], input: string, vars: Record<string, string>) => {
  const exact = entries.find(({ key }) => key === input && key !== 'default');
  if (exact) {
    return interpolate(exact.value, vars);
  }
  for (const { key, value } of entries.filter((entry) => entry.key.startsWith('~'))) {
    const match = input.match(key.startsWith('~*') ? new RegExp(key.slice(2), 'i') : new RegExp(key.slice(1)));
    if (match) {
      return interpolate(value, { ...vars, ...match.groups });
    }
  }
  return interpolate(entries.find(({ key }) => key === 'default')?.value ?? '', vars);
};

const renderAccessLogLine = (requestUri: string, referer = '') => {
  const [path, ...query] = requestUri.split('?');
  const vars: Record<string, string> = {
    remote_addr: '203.0.113.9',
    time_local: '26/Dec/2026:01:02:03 +0000',
    request: `GET ${requestUri} HTTP/1.1`,
    request_method: 'GET',
    request_uri: requestUri,
    // nginx decodes `$uri` once and merges its slashes.
    uri: decodeURIComponent(path).replace(/\/{2,}/g, '/'),
    args: query.join('?'),
    query_string: query.join('?'),
    server_protocol: 'HTTP/1.1',
    status: '200',
    body_bytes_sent: '512',
    http_referer: referer,
    http_user_agent: 'test-agent',
    request_time: '0.042',
    upstream_status: '200',
    upstream_response_time: '0.040',
  };
  for (const map of nginxMaps) {
    vars[map.target] = evaluateMap(map, vars[map.source], vars);
  }
  return interpolate(logFormat, vars);
};

describe('sign vhost log masking (DEV-23126)', () => {
  const TOKEN = 'Zx9TOKENTestValue_-q7';
  const ENCODED_TOKEN = TOKEN.replaceAll('T', '%54');

  // Route params that name a record but grant no access on their own (`$` is a
  // splat). Any other param is treated as a token, so a new route that takes
  // one fails here until the vhost masks it.
  const NON_SECRET_PARAM = /^\$(?:id|folderId|orgId|orgUrl|teamId|teamUrl|url|externalReference)?$/;
  const tokenRoutes = readdirSync(resolve(REPO_ROOT, 'apps/remix/app/routes'), { recursive: true, encoding: 'utf8' })
    .filter((file) => /(?<!\.test)\.tsx?$/.test(file))
    .map((file) =>
      file
        .replace(/\.tsx?$/, '')
        .split(/[/.]/)
        .map((segment) => segment.replace(/\+$/, ''))
        .filter((segment) => !segment.startsWith('_')),
    )
    .filter((segments) => segments.some((segment) => segment.startsWith('$') && !NON_SECRET_PARAM.test(segment)))
    .map((segments) => `/${segments.join('/')}`);

  it.each([
    ...new Set(tokenRoutes),
    // React Router fetches a page's loader data from `<path>.data`.
    '/sign/$token.data',
    '/sign/$token/complete.data',
    // Served by Hono (server/api/files), not by a route file.
    '/api/files/token/$token/envelopeItem/envelope_item_1',
    '/api/files/token/$token/envelope/envelope_1/envelopeItem/envelope_item_1/dataId/data_1/current/item.pdf',
    '/api/files/token/$token/envelopeItem/envelope_item_1/download/signed',
  ])('masks only the token of %s', (route) => {
    const line = renderAccessLogLine(route.replace(/\$\w+/, TOKEN));
    expect(line).toContain(`"GET ${route.replace(/\$\w+/, '[masked]')} HTTP/1.1"`);
  });

  it('finds the token routes the ticket names', () => {
    expect(tokenRoutes).toEqual(
      expect.arrayContaining([
        '/sign/$token',
        '/d/$token',
        '/embed/sign/$token',
        '/embed/direct/$token',
        '/share/$slug',
      ]),
    );
  });

  it.each([
    `/%73ign/${TOKEN}`,
    `/sign%2F${TOKEN}`,
    `/sign/${ENCODED_TOKEN}`,
    `//sign//${TOKEN}`,
    `/SIGN/${TOKEN}`,
    `/sign\\${TOKEN}`,
    `/%2573ign/${TOKEN}`,
    `/sign%252F${TOKEN}/complete`,
    `/x%0A/sign/${TOKEN}/%0Ax`,
    `/https://sign.meetreeve.com/sign/${TOKEN}`,
    `/sign/https://sign.meetreeve.com/sign/${TOKEN}`,
    `/share/sign/${TOKEN}/complete`,
    `/sign/x/envelope/sign/${TOKEN}`,
    `/share/x/envelope${TOKEN}`,
    `/api/files/token/x/envelopeItem/envelope_item_1/download/sign/${TOKEN}`,
    `/embed/v1/authoring/document/create?token=${TOKEN}`,
    `/embed/v1/authoring/document/create?%74oken=${ENCODED_TOKEN}`,
    `/sign/${TOKEN}%3Fredirect%3D1`,
    `/api/v2/envelope?page=1&token=${TOKEN}`,
    `/api/files/envelope/envelope_1/envelopeItem/envelope_item_1?presignToken=${TOKEN}`,
    `/api/trpc/envelope.item.getManyByToken?input=%7B%22json%22%3A%7B%22token%22%3A%22${TOKEN}%22%7D%7D`,
    `/signin?returnTo=%2Fsign%2F${TOKEN}`,
    `/__manifest?paths=%2Fsign%2F${TOKEN}&version=1`,
  ])('logs no token for %s, as the request or as the Referer', (url) => {
    for (const line of [
      renderAccessLogLine(url),
      renderAccessLogLine('/assets/app.js', `https://sign.meetreeve.com${url}`),
    ]) {
      expect(line).toContain('"GET /');
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain(ENCODED_TOKEN);
    }
  });

  it.each([
    '/t/share/documents',
    '/t/share/settings/members',
    '/o/share/settings/members',
    '/api/reeve-admin/organisations/share/members',
  ])('keeps the path of %s when an identifier matches a token route name', (path) => {
    expect(renderAccessLogLine(path)).toContain(`"GET ${path} HTTP/1.1"`);
  });

  it('masks a query separator encoded into the path', () => {
    const path = '/embed/v1/authoring/document/create';
    expect(renderAccessLogLine(`${path}%3Ftoken%3D${TOKEN}`)).toContain(`"GET ${path}?[masked] HTTP/1.1"`);
  });

  it.each([
    `https://sign.meetreeve.com%2Fsign%2F${TOKEN}`,
    `https://user:${TOKEN}@example.com/`,
    `/sign/${TOKEN}`,
  ])('logs no token for the malformed Referer %s', (referer) => {
    expect(renderAccessLogLine('/assets/app.js', referer)).toContain('"[masked]" "test-agent"');
  });

  it('masks when a map regex errors', () => {
    // nginx then uses `default`, and does so for a path that hits PCRE's match limit.
    const defaults = nginxMaps.map(({ entries }) => entries.find(({ key }) => key === 'default')?.value);
    expect(defaults).toEqual(['/[masked]', '?[masked]', '[masked]']);
  });

  it('keeps the method, path, status, timing and Referer origin', () => {
    expect(renderAccessLogLine(`/sign/${TOKEN}/complete?redirect=1`, `https://sign.meetreeve.com/sign/${TOKEN}`)).toBe(
      '203.0.113.9 - - [26/Dec/2026:01:02:03 +0000] "GET /sign/[masked]/complete?[masked] HTTP/1.1" 200 512 ' +
        '"https://sign.meetreeve.com" "test-agent" rt=0.042 us="200" urt="0.040"',
    );
    expect(renderAccessLogLine('/api/health')).toContain('"GET /api/health HTTP/1.1" 200 512 "-"');
  });

  it('applies to both server blocks, and keeps request lines out of error.log', () => {
    // error.log has no format: every request-level message carries the raw
    // request line and Referer, so only the level can keep tokens out.
    const directives = nginx
      .split(/^server \{$/m)
      .map((block) => [...block.matchAll(/^\s*((?:access|error)_log\s[^;]*);/gm)].map(([, directive]) => directive));
    const expected = [
      `access_log /var/log/nginx/access.log ${logFormatName}`,
      'error_log /var/log/nginx/error.log emerg',
    ];
    expect(directives).toEqual([[], expected, expected]);
  });

  it('prefixes every shared name with sign_ and uses nothing from another site', () => {
    // nginx shares map, capture and log_format names across all sites on the box.
    const captures = [...nginx.matchAll(/\(\?<(\w+)>/g)].map(([, name]) => name);
    const names = [logFormatName, ...nginxMaps.map(({ target }) => target), ...captures];
    expect(names.filter((name) => !name.startsWith('sign_'))).toEqual([]);
    expect(nginx).not.toMatch(/\$reeve_/);
  });
});
