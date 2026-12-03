import { describe, expect, it } from 'vitest';
import {
  base64DecodedLength,
  decodeBase64Strict,
  looksLikeSvg,
  safeMediaFilename,
  sniffImage,
} from './media-sniff';

const text = (value: string) => [...value].map((char) => char.charCodeAt(0));
const be16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const le16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
const le32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
const bytes = (...parts: number[][]) => new Uint8Array(parts.flat());

function png(width: number, height: number) {
  return bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    be32(13),
    text('IHDR'),
    be32(width),
    be32(height),
    [8, 6, 0, 0, 0],
    be32(0), // CRC (not checked)
  );
}

function jpeg(width: number, height: number, frameMarker = 0xc0) {
  const app0 = [0xff, 0xe0, ...be16(16), ...text('JFIF'), 0, 1, 1, 0, ...be16(1), ...be16(1), 0, 0];
  const dqt = [0xff, 0xdb, ...be16(5), 0, 1, 2];
  const sof = [0xff, frameMarker, ...be16(11), 8, ...be16(height), ...be16(width), 1, 1, 0x11, 0];
  return bytes([0xff, 0xd8], app0, dqt, sof, [0xff, 0xd9]);
}

function riff(chunk: string, payload: number[]) {
  const body = [...text('WEBP'), ...text(chunk), ...le32(payload.length), ...payload];
  return bytes(text('RIFF'), le32(body.length), body);
}

const webpVp8x = (w: number, h: number) =>
  riff('VP8X', [0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]);
const webpVp8l = (w: number, h: number) =>
  riff('VP8L', [0x2f, ...le32(((w - 1) | ((h - 1) << 14)) >>> 0), 0]);
const webpVp8 = (w: number, h: number) =>
  riff('VP8 ', [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h), 0, 0]);

function avif(brands = ['avif', 'mif1', 'miaf']) {
  const [major, ...compatible] = brands;
  const size = 16 + compatible.length * 4;
  return bytes(be32(size), text('ftyp'), text(major), be32(0), ...compatible.map(text));
}

describe('sniffImage', () => {
  it('reads a PNG and its size', () => {
    expect(sniffImage(png(640, 480))).toEqual({
      mimeType: 'image/png',
      extension: 'png',
      width: 640,
      height: 480,
    });
  });

  it('reads a JPEG and walks the segments to the frame header', () => {
    expect(sniffImage(jpeg(1920, 1080))).toEqual({
      mimeType: 'image/jpeg',
      extension: 'jpg',
      width: 1920,
      height: 1080,
    });
    // Progressive (SOF2) is a frame header too.
    expect(sniffImage(jpeg(300, 200, 0xc2))).toMatchObject({ width: 300, height: 200 });
  });

  it('skips the DHT marker (0xC4) that sits in the frame range', () => {
    const dht = [0xff, 0xc4, ...be16(4), 0, 0];
    const data = jpeg(50, 40);
    const withDht = bytes([0xff, 0xd8], dht, [...data].slice(2));
    expect(sniffImage(withDht)).toMatchObject({ width: 50, height: 40 });
  });

  it('reads the three WebP flavours', () => {
    for (const make of [webpVp8x, webpVp8l, webpVp8]) {
      expect(sniffImage(make(800, 600))).toEqual({
        mimeType: 'image/webp',
        extension: 'webp',
        width: 800,
        height: 600,
      });
    }
  });

  it('recognises AVIF by its brands and gives no dimensions', () => {
    const expected = { mimeType: 'image/avif', extension: 'avif', width: null, height: null };
    expect(sniffImage(avif())).toEqual(expected);
    expect(sniffImage(avif(['mif1', 'avif']))).toEqual(expected);
    expect(sniffImage(avif(['avis', 'msf1']))).toEqual(expected);
  });

  it('refuses other ISO base media files such as HEIC', () => {
    expect(sniffImage(avif(['heic', 'mif1']))).toBeNull();
  });

  it('refuses SVG, GIF, PDF, text and empty input', () => {
    expect(
      sniffImage(new Uint8Array(text('<svg xmlns="http://www.w3.org/2000/svg"/>'))),
    ).toBeNull();
    expect(sniffImage(new Uint8Array(text('GIF89a...')))).toBeNull();
    expect(sniffImage(new Uint8Array(text('%PDF-1.7')))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });

  it('ignores a client claim: the bytes decide', () => {
    // A PNG stays a PNG whatever file name or declared type came with it.
    expect(sniffImage(png(1, 1))?.mimeType).toBe('image/png');
  });
});

describe('sniffImage on malformed input', () => {
  it('never throws on any truncation of a valid file', () => {
    const files = [
      png(10, 20),
      jpeg(10, 20),
      webpVp8x(10, 20),
      webpVp8l(10, 20),
      webpVp8(10, 20),
      avif(),
    ];
    for (const file of files) {
      for (let length = 0; length <= file.length; length += 1) {
        expect(() => sniffImage(file.slice(0, length))).not.toThrow();
      }
    }
  });

  it('keeps the type but gives null dimensions when the header is cut short', () => {
    expect(sniffImage(png(10, 20).slice(0, 18))).toMatchObject({
      mimeType: 'image/png',
      width: null,
      height: null,
    });
    expect(sniffImage(jpeg(10, 20).slice(0, 12))).toMatchObject({
      mimeType: 'image/jpeg',
      width: null,
      height: null,
    });
    expect(sniffImage(webpVp8x(10, 20).slice(0, 24))).toMatchObject({
      mimeType: 'image/webp',
      width: null,
      height: null,
    });
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff]))).toMatchObject({
      mimeType: 'image/jpeg',
      width: null,
    });
  });

  it('gives null dimensions for zero sizes and garbage after the signature', () => {
    expect(sniffImage(png(0, 0))).toMatchObject({ width: null, height: null });
    expect(sniffImage(jpeg(0, 0))).toMatchObject({ width: null, height: null });
    const garbage = new Uint8Array(64).fill(0xff);
    garbage.set([0xff, 0xd8, 0xff]);
    expect(() => sniffImage(garbage)).not.toThrow();
    expect(sniffImage(garbage)).toMatchObject({
      mimeType: 'image/jpeg',
      width: null,
      height: null,
    });
  });

  it('stops at the scan marker when no frame header came first', () => {
    const data = bytes(
      [0xff, 0xd8],
      [0xff, 0xda, ...be16(2)],
      [0xff, 0xc0, ...be16(11), 8, ...be16(5), ...be16(5)],
    );
    expect(sniffImage(data)).toMatchObject({ width: null, height: null });
  });

  it('survives a segment length that points past the end', () => {
    const data = bytes([0xff, 0xd8], [0xff, 0xe0, ...be16(0xffff)], [1, 2, 3]);
    expect(sniffImage(data)).toMatchObject({ mimeType: 'image/jpeg', width: null, height: null });
    const zeroLength = bytes([0xff, 0xd8], [0xff, 0xe0, 0, 0], [1, 2, 3]);
    expect(sniffImage(zeroLength)).toMatchObject({ width: null, height: null });
  });
});

describe('looksLikeSvg', () => {
  it('spots SVG and XML prologs', () => {
    expect(looksLikeSvg(new Uint8Array(text('<svg viewBox="0 0 1 1"></svg>')))).toBe(true);
    expect(looksLikeSvg(new Uint8Array(text('  <?xml version="1.0"?><svg/>')))).toBe(true);
    expect(looksLikeSvg(png(1, 1))).toBe(false);
  });
});

describe('decodeBase64Strict', () => {
  const encode = (data: number[]) => Buffer.from(data).toString('base64');

  it('decodes valid base64 with and without padding', () => {
    for (const data of [[1], [1, 2], [1, 2, 3], [1, 2, 3, 4], [255, 254, 253, 252, 251]]) {
      const result = decodeBase64Strict(encode(data), 100);
      expect(result).toEqual({ ok: true, bytes: new Uint8Array(data) });
    }
  });

  it('rejects whitespace, data URLs, URL-safe characters, bad padding and wrong length', () => {
    const bad = [
      'AA AA',
      'AAAA\n',
      'data:image/png;base64,AAAA',
      'AA-_',
      'AA=A',
      'A===',
      'AAA',
      'AAAAA=',
      '====',
      '!!!!',
    ];
    for (const input of bad) {
      const result = decodeBase64Strict(input, 100);
      expect(result.ok, input).toBe(false);
    }
  });

  it('rejects empty input', () => {
    expect(decodeBase64Strict('', 100)).toMatchObject({ ok: false });
  });

  it('flags oversized payloads as tooLarge without decoding them', () => {
    const big = Buffer.alloc(300).toString('base64');
    expect(decodeBase64Strict(big, 299)).toEqual({ ok: false, reason: 'tooLarge' });
    expect(decodeBase64Strict(big, 300)).toMatchObject({ ok: true });
    // An enormous junk string is refused on length alone.
    expect(decodeBase64Strict('A'.repeat(4_000_000), 1000)).toEqual({
      ok: false,
      reason: 'tooLarge',
    });
  });

  it('computes the decoded length from length and padding', () => {
    expect(base64DecodedLength('QQ==')).toBe(1);
    expect(base64DecodedLength('QUI=')).toBe(2);
    expect(base64DecodedLength('QUJD')).toBe(3);
  });
});

describe('safeMediaFilename', () => {
  it('keeps the last path segment only', () => {
    expect(safeMediaFilename('C:\\Users\\x\\photo.png', 'png')).toBe('photo.png');
    expect(safeMediaFilename('../../etc/photo.png', 'png')).toBe('photo.png');
    expect(safeMediaFilename('/a/b/', 'png')).toBe('upload.png');
  });

  it('makes the extension consistent with the sniffed type', () => {
    expect(safeMediaFilename('photo.png', 'jpg')).toBe('photo.jpg');
    expect(safeMediaFilename('photo.PNG', 'png')).toBe('photo.png');
    expect(safeMediaFilename('photo.jpeg', 'jpg')).toBe('photo.jpeg');
    expect(safeMediaFilename('photo.svg', 'webp')).toBe('photo.webp');
    expect(safeMediaFilename('photo', 'avif')).toBe('photo.avif');
    expect(safeMediaFilename('holiday.2026', 'png')).toBe('holiday.2026.png');
  });

  it('strips control characters and leading dots, and never returns an empty stem', () => {
    expect(safeMediaFilename('a\u0000b\nc.png', 'png')).toBe('abc.png');
    expect(safeMediaFilename('...hidden.png', 'png')).toBe('hidden.png');
    expect(safeMediaFilename('', 'png')).toBe('upload.png');
    expect(safeMediaFilename('.png', 'png')).toBe('png.png');
    expect(safeMediaFilename('photo.', 'png')).toBe('photo.png');
  });

  it('is at most 200 characters, extension included', () => {
    const name = safeMediaFilename(`${'x'.repeat(500)}.png`, 'png');
    expect(name).toHaveLength(200);
    expect(name.endsWith('.png')).toBe(true);
    expect(safeMediaFilename('y'.repeat(500), 'jpg')).toHaveLength(200);
  });
});
