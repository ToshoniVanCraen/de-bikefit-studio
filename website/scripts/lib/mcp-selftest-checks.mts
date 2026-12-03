/**
 * Pure helpers of the MCP self-test section (`scripts/selftest/mcp.mts`): no
 * database, no Next runtime, so `mcp-selftest-checks.test.ts` covers them.
 *
 *  - {@link minimalPng}: a real, valid PNG for the media upload;
 *  - {@link deniedToolNames}: tool names that look like user, password, MFA,
 *    agent-token or e-mail-service management (none may exist);
 *  - {@link forbiddenToolImports}: modules a tool file must never import
 *    (the human-only write paths);
 *  - {@link leakedFragments}: secrets that must appear in no tool response.
 */
import { deflateSync, crc32 } from 'node:zlib';

// --- a real PNG ----------------------------------------------------------------------------

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

/** A valid `width` x `height` 8-bit RGB PNG filled with one colour. */
export function minimalPng(width = 2, height = 2, rgb: [number, number, number] = [200, 30, 40]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(width).fill(rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- tool names --------------------------------------------------------------------------------

/**
 * Tools that mention a user on purpose, each with the reason it is fine:
 *  - `users_list`: read only, no hash field (the section checks the JSON);
 *  - `provider_create_for_user`: links an EXISTING account to a provider profile; it creates no
 *    login, changes no role and returns no password (a new login needs the step-up).
 */
export const USER_NAMED_TOOLS: readonly string[] = ['users_list', 'provider_create_for_user'];

const DENIED_SEGMENTS = new Set([
  'password',
  'passwords',
  'mfa',
  '2fa',
  'totp',
  'reauth',
  'stepup',
  'credential',
  'credentials',
  'login',
  'logout',
  'session',
  'sessions',
  'role',
  'roles',
  'smtp',
  'resend',
  'token',
  'tokens',
  'user',
  'users',
]);

/** Names (of `names`) that look like user, password, MFA, token or e-mail-service management. */
export function deniedToolNames(names: readonly string[]): string[] {
  return names.filter((name) => {
    if (USER_NAMED_TOOLS.includes(name)) return false;
    const segments = name.toLowerCase().split('_');
    // `copy_tokens_list` lists copy tokens ({{telefoon}}), not credentials.
    if (name === 'copy_tokens_list') return false;
    if (segments.some((segment) => DENIED_SEGMENTS.has(segment))) return true;
    return (
      segments.includes('email') && segments.some((s) => ['service', 'key', 'api'].includes(s))
    );
  });
}

// --- imports a tool file must not have --------------------------------------------------------

/**
 * Module specifiers a tool file must never import: the human-only write paths (users, roles and
 * passwords, MFA, agent tokens, the e-mail service, sessions, the auth guard) and the database
 * handle (CLAUDE.md §3: tools call the library, never `getCmsDb()`).
 */
const FORBIDDEN_IMPORTS: ReadonlyArray<{ pattern: RegExp; why: string }> = [
  { pattern: /^@\/lib\/cms\/users$/, why: 'user management' },
  { pattern: /^@\/lib\/cms\/password(-upgrade)?$/, why: 'passwords' },
  { pattern: /^@\/lib\/cms\/auth$/, why: 'the auth guard and changePassword' },
  { pattern: /^@\/lib\/cms\/session$/, why: 'sessions' },
  { pattern: /^@\/lib\/cms\/api-tokens$/, why: 'agent tokens' },
  { pattern: /^@\/lib\/cms\/api-token-revoke$/, why: 'agent tokens' },
  { pattern: /^@\/lib\/cms\/actions\/api-tokens$/, why: 'agent tokens' },
  { pattern: /^@\/lib\/email\/(repo|actions|settings)$/, why: 'the e-mail service' },
  { pattern: /^@\/db\/cms$/, why: 'the database handle' },
];

/** What the one allowed MFA import may bring in: a read of who has set up two-step login. */
const ALLOWED_MFA_NAMES = ['listMfaEnrolledUserIds'];

const SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
const NAMED_FROM_MFA =
  /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]@\/lib\/cms\/mfa\/[^'"]*['"]/g;

/** The forbidden imports of one source file, as `specifier (why)`; empty when clean. */
export function forbiddenToolImports(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[1];
    const rule = FORBIDDEN_IMPORTS.find((entry) => entry.pattern.test(specifier));
    if (rule) found.push(`${specifier} (${rule.why})`);
  }
  for (const match of source.matchAll(NAMED_FROM_MFA)) {
    const names = match[1]
      .split(',')
      .map((part) => part.replace(/^\s*type\s+/, '').trim())
      .filter(Boolean);
    for (const name of names) {
      if (!ALLOWED_MFA_NAMES.includes(name)) found.push(`@/lib/cms/mfa/* ${name} (two-step login)`);
    }
  }
  // A bare `import '@/lib/cms/mfa/...'` or a namespace import brings in everything.
  if (/import\s*\*\s*as\s+\w+\s+from\s*['"]@\/lib\/cms\/mfa\//.test(source)) {
    found.push('@/lib/cms/mfa/* namespace import (two-step login)');
  }
  return found;
}

// --- secrets in responses ------------------------------------------------------------------------

/** Words that betray a secret field in a response body (the token itself is checked separately). */
export const SECRET_FRAGMENTS: readonly string[] = [
  'passwordHash',
  'password_hash',
  'tokenHash',
  'token_hash',
  'cancelTokenHash',
  'refreshToken',
  'accessToken',
  'secret',
];

/** Which secrets appear in `body`: the plaintext `tokens` (given) and any of {@link SECRET_FRAGMENTS}. */
export function leakedFragments(body: string, tokens: readonly string[]): string[] {
  const leaks = SECRET_FRAGMENTS.filter((fragment) => body.includes(fragment));
  if (tokens.some((token) => token && body.includes(token))) leaks.push('<an agent token>');
  return leaks;
}
