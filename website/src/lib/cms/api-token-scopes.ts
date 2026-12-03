/**
 * What an agent token may do beyond reading non-personal site data
 * (`docs/mcp.md`). Chosen per token in Beheer → Agent-toegang and enforced per
 * tool by the MCP dispatcher (`src/lib/mcp/dispatch.ts`), on top of the owner's
 * role permissions, which the library keeps checking itself.
 *
 * Pure and client-safe: the admin form imports the labels.
 */
export const API_TOKEN_SCOPES = [
  'content',
  'publish',
  'settings',
  'offer',
  'bookings',
  'insight',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

export function isApiTokenScope(value: unknown): value is ApiTokenScope {
  return typeof value === 'string' && (API_TOKEN_SCOPES as readonly string[]).includes(value);
}

/** Keeps the known scopes of a stored or posted list, in the canonical order, without duplicates. */
export function normalizeApiTokenScopes(values: readonly unknown[]): ApiTokenScope[] {
  return API_TOKEN_SCOPES.filter((scope) => values.includes(scope));
}

/** Dutch label and one-line explanation per scope, for the admin form and the token list. */
export const API_TOKEN_SCOPE_LABELS: Readonly<
  Record<ApiTokenScope, { label: string; description: string }>
> = Object.freeze({
  content: {
    label: 'Inhoud bewerken',
    description:
      'Pagina’s en blokken als concept aanmaken, bewerken en verwijderen; media uploaden en beheren.',
  },
  publish: {
    label: 'Publiceren',
    description:
      'Pagina’s publiceren of offline halen, menu’s en redirects wijzigen. Dit is meteen zichtbaar op de website.',
  },
  settings: {
    label: 'Instellingen',
    description:
      'Site-instellingen wijzigen: contact, SEO, bedrijfsgegevens, regels, boekingsregels.',
  },
  offer: {
    label: 'Aanbod en planning',
    description: 'Aanbod, prijzen, locaties en aanbieders met hun uren en uitzonderingen beheren.',
  },
  bookings: {
    label: 'Afspraken',
    description:
      'Afspraken en beoordelingen lezen en afhandelen. Geeft toegang tot persoonsgegevens van klanten.',
  },
  insight: {
    label: 'Inzicht',
    description: 'Auditlog, Analytics en de gebruikerslijst lezen.',
  },
});
