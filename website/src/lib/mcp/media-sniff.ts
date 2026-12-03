/**
 * Pure helpers for the agent media upload (`tools/media.ts`): strict base64
 * decoding, content sniffing, header dimension probing and file names. No
 * database, no Next runtime, and nothing here throws on malformed bytes: an
 * unreadable header yields `null`, never an exception.
 *
 * The type of an upload is decided by its bytes, never by what the client says
 * it is. Only formats the media library can show are recognised; SVG is
 * deliberately not (it is not sanitised on upload, so it stays a Beheer → Media
 * action for a human).
 */

export type SniffedImage = {
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif';
  /** Canonical extension without the dot. */
  extension: 'jpg' | 'png' | 'webp' | 'avif';
  /** Pixel size from the header; `null` for AVIF or when the header is unreadable. */
  width: number | null;
  height: number | null;
};

// ---------------------------------------------------------------------------
// Base64
// ---------------------------------------------------------------------------

// Linear-time on purpose (no nested groups): the input can be megabytes long.
// Length % 4 and the padding count are checked alongside it.
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decoded size implied by a (well-formed) base64 string length and padding. */
export function base64DecodedLength(input: string): number {
  const padding = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0;
  return Math.floor((input.length / 4) * 3) - padding;
}

export type Base64Result = { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

/**
 * Strict standard-alphabet base64: no data-URL prefix, no whitespace or line
 * breaks, correct padding. The size is checked from the string length BEFORE
 * anything is allocated, so an oversized payload costs nothing.
 */
export function decodeBase64Strict(input: string, maxBytes: number): Base64Result {
  if (input.length === 0) return { ok: false, reason: 'dataBase64 is empty.' };
  // Cheapest check first: no regex or allocation for an oversized string.
  if (input.length > Math.ceil(maxBytes / 3) * 4) return { ok: false, reason: 'tooLarge' };
  if (input.length % 4 !== 0 || !BASE64_PATTERN.test(input)) {
    return {
      ok: false,
      reason:
        'dataBase64 is not valid base64: send the standard alphabet as one unbroken string, without a "data:" prefix.',
    };
  }
  if (base64DecodedLength(input) > maxBytes) return { ok: false, reason: 'tooLarge' };
  return { ok: true, bytes: new Uint8Array(Buffer.from(input, 'base64')) };
}

// ---------------------------------------------------------------------------
// Sniffing
// ---------------------------------------------------------------------------

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, index) => bytes[offset + index] === value);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || bytes.length < offset + length) return '';
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

function u16be(bytes: Uint8Array, at: number): number | null {
  return at >= 0 && at + 2 <= bytes.length ? (bytes[at] << 8) | bytes[at + 1] : null;
}

function u32be(bytes: Uint8Array, at: number): number | null {
  if (at < 0 || at + 4 > bytes.length) return null;
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function u16le(bytes: Uint8Array, at: number): number | null {
  return at >= 0 && at + 2 <= bytes.length ? bytes[at] | (bytes[at + 1] << 8) : null;
}

function u24le(bytes: Uint8Array, at: number): number | null {
  if (at < 0 || at + 3 > bytes.length) return null;
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

type Size = { width: number; height: number } | null;

const validSize = (width: number | null, height: number | null): Size =>
  width !== null && height !== null && width > 0 && height > 0 ? { width, height } : null;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function pngSize(bytes: Uint8Array): Size {
  // 8 signature bytes, then the IHDR chunk: length (4), "IHDR" (4), width, height.
  if (ascii(bytes, 12, 4) !== 'IHDR') return null;
  return validSize(u32be(bytes, 16), u32be(bytes, 20));
}

/** Walks the segments up to the first start-of-frame marker. */
function jpegSize(bytes: Uint8Array): Size {
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return null;
    while (bytes[i + 1] === 0xff) i += 1; // fill bytes
    const marker = bytes[i + 1];
    if (marker === undefined) return null;
    // Standalone markers have no length: TEM, RSTn, SOI.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS before any frame header
    const length = u16be(bytes, i + 2);
    if (length === null || length < 2) return null;
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      // FF Cn, length (2), precision (1), height (2), width (2)
      return validSize(u16be(bytes, i + 7), u16be(bytes, i + 5));
    }
    i += 2 + length;
  }
  return null;
}

function webpSize(bytes: Uint8Array): Size {
  const chunk = ascii(bytes, 12, 4);
  const data = 20;
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height.
    if (!startsWith(bytes, [0x9d, 0x01, 0x2a], data + 3)) return null;
    const width = u16le(bytes, data + 6);
    const height = u16le(bytes, data + 8);
    return validSize(
      width === null ? null : width & 0x3fff,
      height === null ? null : height & 0x3fff,
    );
  }
  if (chunk === 'VP8L') {
    if (bytes[data] !== 0x2f) return null;
    const bits = u32le(bytes, data + 1);
    if (bits === null) return null;
    return validSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === 'VP8X') {
    const width = u24le(bytes, data + 4);
    const height = u24le(bytes, data + 7);
    return validSize(width === null ? null : width + 1, height === null ? null : height + 1);
  }
  return null;
}

function u32le(bytes: Uint8Array, at: number): number | null {
  if (at < 0 || at + 4 > bytes.length) return null;
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

/** `ftyp` box whose major or compatible brands include `avif` / `avis`. */
function isAvif(bytes: Uint8Array): boolean {
  if (ascii(bytes, 4, 4) !== 'ftyp') return false;
  const boxSize = u32be(bytes, 0);
  if (boxSize === null || boxSize < 16) return false;
  const end = Math.min(boxSize, bytes.length);
  const isBrand = (brand: string) => brand === 'avif' || brand === 'avis';
  if (isBrand(ascii(bytes, 8, 4))) return true;
  for (let at = 16; at + 4 <= end; at += 4) {
    if (isBrand(ascii(bytes, at, 4))) return true;
  }
  return false;
}

/**
 * Identifies JPEG, PNG, WebP and AVIF from the first bytes. Returns `null` for
 * anything else, including SVG, GIF and HEIC. Never throws.
 */
export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  try {
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
      const size = jpegSize(bytes);
      return {
        mimeType: 'image/jpeg',
        extension: 'jpg',
        width: size?.width ?? null,
        height: size?.height ?? null,
      };
    }
    if (startsWith(bytes, PNG_SIGNATURE)) {
      const size = pngSize(bytes);
      return {
        mimeType: 'image/png',
        extension: 'png',
        width: size?.width ?? null,
        height: size?.height ?? null,
      };
    }
    if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
      const size = webpSize(bytes);
      return {
        mimeType: 'image/webp',
        extension: 'webp',
        width: size?.width ?? null,
        height: size?.height ?? null,
      };
    }
    if (isAvif(bytes)) {
      return { mimeType: 'image/avif', extension: 'avif', width: null, height: null };
    }
  } catch {
    return null;
  }
  return null;
}

/** True when the bytes look like SVG/XML text, to give a precise refusal message. */
export function looksLikeSvg(bytes: Uint8Array): boolean {
  const head = ascii(bytes, 0, Math.min(bytes.length, 512)).toLowerCase();
  return head.includes('<svg') || head.trimStart().startsWith('<?xml');
}

// ---------------------------------------------------------------------------
// File name
// ---------------------------------------------------------------------------

const MAX_FILENAME = 200;
const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'jpe',
  'png',
  'webp',
  'avif',
  'gif',
  'svg',
  'heic',
  'heif',
  'bmp',
  'tif',
  'tiff',
]);

/**
 * Last path segment of `raw` (either slash style), control characters removed,
 * at most 200 characters, with an extension that matches the sniffed type: an
 * extension that already fits (`jpeg` for JPEG) is kept in lower case, any other
 * image extension is replaced and a name without one gets it appended.
 */
export function safeMediaFilename(raw: string, extension: SniffedImage['extension']): string {
  const segment = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = segment
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/^\.+/, '');

  const dot = cleaned.lastIndexOf('.');
  const currentExt = dot > 0 ? cleaned.slice(dot + 1).toLowerCase() : '';
  const stem = (dot > 0 && IMAGE_EXTENSIONS.has(currentExt) ? cleaned.slice(0, dot) : cleaned)
    .trim()
    .replace(/\.+$/, '');

  const fits =
    extension === 'jpg' ? currentExt === 'jpg' || currentExt === 'jpeg' : currentExt === extension;
  const finalExt = fits ? currentExt : extension;

  const base = (stem.trim() || 'upload').slice(0, MAX_FILENAME - finalExt.length - 1);
  return `${base}.${finalExt}`;
}
