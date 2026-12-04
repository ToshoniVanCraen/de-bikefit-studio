import type { TableCounts } from '@/lib/content-refresh/types';

/** Dutch names of the copied tables, in the order the admin page lists them. */
export const TABLE_LABELS: ReadonlyArray<readonly [table: string, label: string]> = [
  ['cms_pages', 'Pagina’s'],
  ['cms_blocks', 'Blokken'],
  ['cms_navigation', 'Menu’s'],
  ['cms_redirects', 'Redirects'],
  ['cms_media', 'Media (bestanden)'],
  ['cms_media_blobs', 'Media (inhoud)'],
  ['cms_offerings', 'Aanbod'],
  ['cms_offering_variants', 'Varianten van het aanbod'],
  ['cms_offering_addons', 'Opties bij het aanbod'],
  ['cms_services', 'Diensten'],
  ['cms_locations', 'Locaties'],
  ['cms_site_settings', 'Instellingen'],
];

/** `[table, label]` for every table in either count list: known ones first, in order, then any other. */
export function tableRows(...lists: TableCounts[]): Array<[string, string]> {
  const present = new Set(lists.flatMap((list) => Object.keys(list)));
  const known = TABLE_LABELS.filter(([table]) => present.has(table)).map(
    ([table, label]): [string, string] => [table, label],
  );
  const knownNames = new Set(TABLE_LABELS.map(([table]) => table));
  const others = [...present]
    .filter((table) => !knownNames.has(table))
    .sort()
    .map((table): [string, string] => [table, table]);
  return [...known, ...others];
}

const NUMBER = new Intl.NumberFormat('nl-BE');
const MEGABYTES = new Intl.NumberFormat('nl-BE', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

export function formatCount(value: number | undefined): string {
  return value === undefined ? '–' : NUMBER.format(value);
}

export function formatMegabytes(bytes: number): string {
  return `${MEGABYTES.format(bytes / (1024 * 1024))} MB`;
}

export function formatSeconds(ms: number): string {
  return `${MEGABYTES.format(ms / 1000)} s`;
}

/** "Pagina’s 12 · Blokken 80 · …": one line per back-up, counts only. */
export function describeCounts(counts: TableCounts): string {
  return tableRows(counts)
    .map(([table, label]) => `${label} ${formatCount(counts[table])}`)
    .join(' · ');
}
