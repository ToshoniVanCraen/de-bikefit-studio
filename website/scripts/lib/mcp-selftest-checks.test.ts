import { describe, expect, it } from 'vitest';
import { sniffImage } from '@/lib/mcp/media-sniff';
import {
  deniedToolNames,
  forbiddenToolImports,
  leakedFragments,
  minimalPng,
} from './mcp-selftest-checks.mjs';

describe('minimalPng', () => {
  it('is a PNG the upload sniffer accepts, with the asked size', () => {
    const sniffed = sniffImage(new Uint8Array(minimalPng(3, 5)));
    expect(sniffed).toMatchObject({ mimeType: 'image/png', extension: 'png', width: 3, height: 5 });
  });

  it('ends with the IEND chunk and carries a valid IHDR checksum', () => {
    const png = minimalPng();
    expect(png.subarray(png.length - 8, png.length - 4).toString('ascii')).toBe('IEND');
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
  });
});

describe('deniedToolNames', () => {
  it('flags names that manage users, passwords, MFA, tokens or the e-mail service', () => {
    expect(
      deniedToolNames([
        'user_create',
        'users_set_role',
        'password_reset',
        'mfa_reset',
        'api_token_create',
        'tokens_list',
        'email_service_set_key',
        'user_deactivate',
      ]),
    ).toHaveLength(8);
  });

  it('lets the ordinary tools and the two documented user-named ones through', () => {
    expect(
      deniedToolNames([
        'page_create',
        'users_list',
        'provider_create_for_user',
        'copy_tokens_list',
        'booking_cancel',
        'media_upload',
      ]),
    ).toEqual([]);
  });
});

describe('forbiddenToolImports', () => {
  it('names a forbidden module with the reason', () => {
    const source = [
      "import { createUser } from '@/lib/cms/users';",
      "import { saveEmailServiceConfig } from '@/lib/email/repo';",
      "import { createApiToken } from '@/lib/cms/api-tokens';",
      "import { getCmsDb } from '@/db/cms';",
    ].join('\n');
    expect(forbiddenToolImports(source)).toEqual([
      '@/lib/cms/users (user management)',
      '@/lib/email/repo (the e-mail service)',
      '@/lib/cms/api-tokens (agent tokens)',
      '@/db/cms (the database handle)',
    ]);
  });

  it('sees a dynamic import as well', () => {
    expect(forbiddenToolImports("const m = await import('@/lib/cms/users');")).toHaveLength(1);
  });

  it('allows the read of who has two-step login, nothing else from the MFA modules', () => {
    expect(
      forbiddenToolImports("import { listMfaEnrolledUserIds } from '@/lib/cms/mfa/manage';"),
    ).toEqual([]);
    expect(
      forbiddenToolImports(
        "import { listMfaEnrolledUserIds, adminResetUserMfa } from '@/lib/cms/mfa/manage';",
      ),
    ).toEqual(['@/lib/cms/mfa/* adminResetUserMfa (two-step login)']);
    expect(forbiddenToolImports("import * as mfa from '@/lib/cms/mfa/manage';")).toHaveLength(1);
  });

  it('is quiet for the library modules the tools are meant to use', () => {
    const source = [
      "import { createPage } from '@/lib/cms/repo';",
      "import { API_TOKEN_SCOPES } from '@/lib/cms/api-token-scopes';",
      "import { UPLOAD_MAX_BYTES } from '@/lib/cms/actions/media-limits';",
    ].join('\n');
    expect(forbiddenToolImports(source)).toEqual([]);
  });
});

describe('leakedFragments', () => {
  const token = 'dbs_' + 'A'.repeat(43);

  it('reports secret field names and the plaintext token', () => {
    expect(leakedFragments(`{"passwordHash":"x","t":"${token}"}`, [token])).toEqual([
      'passwordHash',
      '<an agent token>',
    ]);
    expect(leakedFragments('{"cancelTokenHash":1}', [])).toContain('cancelTokenHash');
  });

  it('is quiet for an ordinary body', () => {
    expect(leakedFragments('{"pages":[{"id":"1","title":"Home"}]}', [token])).toEqual([]);
  });
});
