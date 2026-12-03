import { z } from 'zod';
import { DEFAULT_LOCALE } from '@/db/cms-schema';
import type { McpToolResult } from '../types';

/** Shared bits of the site tools (menus, redirects, settings, insight). */

/** Menus and settings are stored per locale; today only `nl` exists. */
export const localeInput = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, 'Use a language code such as "nl".')
  .optional()
  .describe(`Language code of the content, default "${DEFAULT_LOCALE}".`);

export function localeOrDefault(locale: string | undefined): string {
  return locale ?? DEFAULT_LOCALE;
}

/** A library `RepoResult` as a tool result; the Dutch message is passed through. */
export function fromRepo<T>(
  result: { ok: true; data: T } | { ok: false; message: string },
): McpToolResult {
  return result.ok ? { ok: true, data: result.data } : { ok: false, message: result.message };
}

export function refuse(message: string): McpToolResult {
  return { ok: false, message };
}
