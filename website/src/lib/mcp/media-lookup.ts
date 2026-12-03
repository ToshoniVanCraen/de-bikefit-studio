import 'server-only';
import type { CmsMedia } from '@/db/cms-schema';
import { mediaUrl } from '@/lib/cms/content';
import { listMedia } from '@/lib/cms/repo';

/**
 * Media helpers shared by the page and media tools. The library's media
 * writers (`updateMediaAlt`, `deleteMedia`, `restoreMedia`) do not check that
 * the row exists, so the tools look it up through the permission-checked
 * reader first and answer with a clear message.
 */

export async function findMedia(mediaId: string): Promise<CmsMedia | null> {
  const rows = await listMedia(true);
  return rows.find((row) => row.id === mediaId) ?? null;
}

/** JSON-safe media row: metadata and the public URL path, never bytes. */
export function toMediaJson(media: CmsMedia) {
  return {
    id: media.id,
    filename: media.filename,
    mimeType: media.mimeType,
    sizeBytes: media.sizeBytes,
    width: media.width,
    height: media.height,
    alt: media.alt,
    urlPath: mediaUrl(media),
    createdAt: media.createdAt.toISOString(),
    deletedAt: media.deletedAt ? media.deletedAt.toISOString() : null,
  };
}
