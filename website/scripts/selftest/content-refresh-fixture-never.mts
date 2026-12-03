/**
 * Self-test section 22, the fixture's second half (`./content-refresh-fixture.mts`):
 * the row helper and the rows of every table the refresh must never touch.
 */
import type { PGlite } from '@electric-sql/pglite';

export type Side = 'prod' | 'stg';

/** Strings that exist only in fixture content and must appear in no audit row, backup list or message. */
export const SECRETS = {
  pageTitle: 'GEHEIM-Titel-Productie',
  blockText: 'GEHEIM-Bloktekst-Productie',
  stagingTitle: 'GEHEIM-Titel-Staging',
  customerEmail: 'klant-geheim@example.test',
  customerName: 'GEHEIM Klant Fake',
  reviewBody: 'GEHEIM-Review-Tekst',
  analytics: 'GEHEIM-ANALYTICS-ID',
  passwordHash: 'GEHEIM-wachtwoord-hash',
};

type Row = Record<string, unknown>;

/** `INSERT INTO t (cols) VALUES ($1…)`; Postgres infers the parameter types (jsonb from text, bytea from a Buffer). */
export async function ins(db: PGlite, table: string, row: Row): Promise<void> {
  const cols = Object.keys(row);
  await db.query(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols
      .map((_, i) => `$${i + 1}`)
      .join(', ')})`,
    Object.values(row),
  );
}

export const json = (value: unknown) => JSON.stringify(value);

/** One or more rows in every table the refresh must never touch (staging) and the personal data of production. */
export async function seedNeverTouched(db: PGlite, side: Side): Promise<void> {
  const prod = side === 'prod';
  const p = prod ? 'p' : 's';
  const admin = `u-${p}-admin`;
  await ins(db, 'cms_providers', {
    id: `pr-${p}1`,
    user_id: `u-${p}-prov`,
    display_name: `Aanbieder ${p}`,
  });
  await ins(db, 'cms_provider_services', { provider_id: `pr-${p}1`, service_id: `svc-${p}1` });
  if (!prod) {
    await ins(db, 'cms_providers', {
      id: 'pr-s2',
      user_id: 'u-s-editor',
      display_name: 'Zonder diensten',
    });
    await ins(db, 'cms_provider_services', {
      provider_id: 'pr-s1',
      service_id: 'svc-s9',
      location_id: 'loc-s9',
    });
  }
  await ins(db, 'cms_business_hours', {
    id: `bh-${p}1`,
    provider_id: `pr-${p}1`,
    weekday: 2,
    start_minute: 540,
    end_minute: 1020,
  });
  await ins(db, 'cms_availability_exceptions', {
    id: `ae-${p}1`,
    provider_id: `pr-${p}1`,
    date: '2026-12-24',
    kind: 'closed',
  });
  const booking = (id: string, service: string, day: string) =>
    ins(db, 'cms_bookings', {
      id,
      service_id: service,
      provider_id: `pr-${p}1`,
      starts_at: `2026-12-${day}T09:00:00Z`,
      ends_at: `2026-12-${day}T10:30:00Z`,
      customer_name: SECRETS.customerName,
      customer_email: SECRETS.customerEmail,
    });
  await booking(`bk-${p}1`, prod ? 'svc-p1' : 'svc-s9', '01');
  if (!prod) await booking('bk-s2', 'svc-s1', '02');
  // booking add-ons: of-s2 disappears with the refresh (link ends), of-shared exists again (link kept)
  await ins(db, 'cms_booking_addons', {
    id: `ba-${p}1`,
    booking_id: `bk-${p}1`,
    offering_id: `of-${p}2`,
    title: 'Extra',
    minutes: 15,
  });
  await ins(db, 'cms_booking_addons', {
    id: `ba-${p}2`,
    booking_id: `bk-${p}1`,
    offering_id: 'of-shared',
    title: 'Bikefit',
    minutes: 0,
  });
  await ins(db, 'cms_booking_addons', {
    id: `ba-${p}3`,
    booking_id: `bk-${p}1`,
    title: 'Zonder aanbod',
    minutes: 5,
  });
  await ins(db, 'cms_reviews', {
    id: `rv-${p}1`,
    token_hash: `rv-hash-${p}`,
    token_expires_at: '2027-01-01T00:00:00Z',
    customer_name: SECRETS.customerName,
    customer_email: SECRETS.customerEmail,
    service_name: 'Bikefit',
    appointment_at: '2026-11-20T09:00:00Z',
    body: SECRETS.reviewBody,
  });
  await ins(db, 'cms_audit_log', {
    id: `au-${p}1`,
    user_id: admin,
    user_email: `admin-${p}@example.test`,
    action: 'seed',
    entity_type: 'fixture',
    summary: 'vooraf',
  });
  await ins(db, 'cms_integration_settings', {
    key: 'email',
    config: json({ from: 'x@example.test' }),
  });
  await ins(db, 'cms_sessions', {
    id: `se-${p}1`,
    user_id: admin,
    token_hash: `se-hash-${p}`,
    expires_at: '2030-01-01T00:00:00Z',
  });
  await ins(db, 'cms_login_attempts', { id: `la-${p}1`, email: `admin-${p}@example.test` });
  await ins(db, 'cms_booking_rate_limit', { id: `rl-${p}1` });
  await ins(db, 'cms_rate_limits', { scope: `scope-${p}` });
  await ins(db, 'cms_mfa_rate_limits', { scope: `mfa-scope-${p}` });
  await ins(db, 'cms_mfa_factors', { id: `mf-${p}1`, user_id: admin, secret_enc: `enc-${p}` });
  await ins(db, 'cms_mfa_recovery_codes', {
    id: `mr-${p}1`,
    user_id: admin,
    code_hash: `code-${p}`,
  });
  await ins(db, 'cms_mfa_challenges', {
    id: `mc-${p}1`,
    user_id: admin,
    token_hash: `ch-${p}`,
    expires_at: '2030-01-01T00:00:00Z',
  });
  await ins(db, 'cms_mfa_attempts', { id: `ma-${p}1`, user_id: admin });
  await ins(db, 'cms_api_tokens', {
    id: `at-${p}1`,
    user_id: admin,
    name: 'fixture',
    token_hash: `at-hash-${p}`,
    token_hint: 'abcd',
    expires_at: '2030-01-01T00:00:00Z',
  });
  const gate = await db.query<{ id: string }>(
    `INSERT INTO "cms_staging_gate_accounts" ("identifier", "password_hash") VALUES ($1, $2) RETURNING id`,
    [`reviewer-${p}`, 'gate-hash'],
  );
  await ins(db, 'cms_staging_gate_sessions', {
    account_id: gate.rows[0]!.id,
    token_hash: `gs-${p}`,
  });
  await ins(db, 'users', { id: `wu-${p}1`, email: `shop-${p}@example.test` });
  await ins(db, 'products', {
    id: `pd-${p}1`,
    slug: `product-${p}`,
    name: 'Product',
    description: 'Fake',
    price: '9.99',
    category: 'x',
  });
  await ins(db, 'orders', {
    id: `or-${p}1`,
    total_amount: '9.99',
    shipping_address: 'Teststraat 1',
  });
  await ins(db, 'order_items', {
    id: `oi-${p}1`,
    order_id: `or-${p}1`,
    product_id: `pd-${p}1`,
    quantity: 1,
    price_at_purchase: '9.99',
  });
}
