import { describe, expect, it } from 'vitest';
import { describeCounts, formatMegabytes, formatSeconds, tableRows } from './labels';

describe('content refresh labels', () => {
  it('lists known tables in the documented order, then unknown ones', () => {
    const rows = tableRows({ cms_blocks: 1, zzz_other: 2 }, { cms_pages: 3 });
    expect(rows).toEqual([
      ['cms_pages', 'Pagina’s'],
      ['cms_blocks', 'Blokken'],
      ['zzz_other', 'zzz_other'],
    ]);
  });

  it('describes counts on one line', () => {
    expect(describeCounts({ cms_blocks: 80, cms_pages: 12 })).toBe('Pagina’s 12 · Blokken 80');
  });

  it('formats megabytes and seconds with one decimal', () => {
    expect(formatMegabytes(1572864)).toMatch(/^1[,.]5 MB$/);
    expect(formatSeconds(12345)).toMatch(/^12[,.]3 s$/);
  });
});
