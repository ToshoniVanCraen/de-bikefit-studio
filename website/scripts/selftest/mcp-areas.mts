/**
 * Self-test section 21, parts 9 and 10 (`./mcp.mts`): the settings write that
 * must never reset a group to its defaults, and a sample of every other tool
 * module against the real database (menus, redirects, offer, locations,
 * providers, bookings, media, insight), each with the scope it needs and, where
 * personal data is involved, without it.
 */
import { stableStringify } from '@/lib/mcp/page-mapping';
import type { McpKit } from './mcp-kit.mjs';
import type { FlowResult } from './mcp-flow.mjs';

export type Fixtures = {
  /** An admin the lifecycle checks may demote, deactivate and reset. */
  lifecycle: { id: string; email: string };
  /** An admin who is only ever given tokens (the limit of ten). */
  capped: { id: string; email: string };
  /** An account that is made a provider through `provider_create_for_user`. */
  provider: { id: string; email: string };
};

const ALL_SCOPES = ['content', 'publish', 'settings', 'offer', 'bookings', 'insight'];

export async function areaChecks(kit: McpKit, fixtures: Fixtures, flow: FlowResult) {
  const { check, db, admin, schema, call, mint, orm } = kit;
  const { eq, and } = orm;
  const { getNavigation } = await import('@/lib/cms/content');
  const broad = await mint('selftest-breed', ALL_SCOPES);
  const web = await mint('selftest-zonder-aanbod', ['content', 'publish']);
  const bare = await mint('selftest-leesrechten', []);
  const undone: Array<() => Promise<void>> = [];

  // --- 9. settings safety ------------------------------------------------------------------------------
  const readSettings = async () => (await call(bare, 'settings_get')).data?.settings?.booking;
  const booking0 = await readSettings();
  const stored = async () =>
    (
      await db
        .select()
        .from(schema.cmsSiteSettings)
        .where(
          and(eq(schema.cmsSiteSettings.locale, 'nl'), eq(schema.cmsSiteSettings.key, 'booking')),
        )
    )[0]?.value;
  const moved = (Number(booking0.minNoticeHours) + 7) % 1000;
  const partial = await call(broad, 'setting_update', {
    key: 'booking',
    value: { minNoticeHours: moved },
  });
  const afterPartial = await readSettings();
  check(
    '21.9 a valid partial setting_update changes the given field and keeps every other field',
    partial.ok &&
      afterPartial.minNoticeHours === moved &&
      stableStringify(afterPartial) === stableStringify({ ...booking0, minNoticeHours: moved }) &&
      stableStringify((await stored()) ?? null) === stableStringify(afterPartial),
    `minNoticeHours ${booking0.minNoticeHours} -> ${afterPartial?.minNoticeHours}`,
  );
  const invalid = await call(broad, 'setting_update', {
    key: 'booking',
    value: { slotStepMinutes: 1 },
  });
  const unknown = await call(broad, 'setting_update', {
    key: 'booking',
    value: { nonsenseField: 3 },
  });
  const empty = await call(broad, 'setting_update', { key: 'booking', value: {} });
  const afterRefusals = await readSettings();
  check(
    '21.9 an invalid value, an unknown field and an empty change are refused and the stored setting is untouched (not reset to defaults)',
    !invalid.ok &&
      !unknown.ok &&
      unknown.message.includes('Onbekend veld') &&
      !empty.ok &&
      stableStringify(afterRefusals) === stableStringify(afterPartial) &&
      afterRefusals.minNoticeHours === moved,
    `${invalid.message.slice(0, 60)} | ${unknown.message.slice(0, 60)}`,
  );
  const withoutScope = await call(web, 'setting_update', {
    key: 'booking',
    value: { minNoticeHours: 1 },
  });
  check(
    '21.9 a token without the "settings" scope cannot call setting_update (unknown tool) and nothing changes',
    withoutScope.rpcError?.code === -32602 &&
      stableStringify(await readSettings()) === stableStringify(afterPartial),
  );

  // --- 10. a sample of every other area --------------------------------------------------------------------
  const nav = await call(bare, 'navigation_get');
  const main0 = nav.data?.menus?.main ?? [];
  const badNav = await call(broad, 'navigation_update', {
    menu: 'main',
    items: [...main0, { label: 'Kwaad', href: 'javascript:alert(1)' }],
  });
  const navSame = (await call(bare, 'navigation_get')).data?.menus?.main;
  const goodNav = await call(broad, 'navigation_update', {
    menu: 'main',
    items: [...main0, { label: 'MCP-zelftest', href: '/mcp-zelftest' }],
  });
  const publicNav = await getNavigation('nl', 'main');
  check(
    '21.10 navigation: a javascript: href is refused and the menu stays; a valid update is on the public reader at once',
    nav.ok &&
      !badNav.ok &&
      badNav.message.includes('niet-toegelaten schema') &&
      stableStringify(navSame) === stableStringify(main0) &&
      goodNav.ok &&
      publicNav.some((item) => item.label === 'MCP-zelftest'),
    badNav.message.slice(0, 70),
  );

  const redirect = await call(broad, 'redirect_create', {
    fromPath: '/mcp-oud',
    toPath: '/mcp-nieuw',
  });
  const redirectId: string = redirect.data?.id;
  const sameFrom = await call(broad, 'redirect_create', {
    fromPath: '/mcp-oud',
    toPath: '/ergens',
  });
  const retarget = await call(broad, 'redirect_update', {
    redirectId,
    toPath: '/mcp-nieuwer',
    statusCode: 302,
  });
  const disabled = await call(broad, 'redirect_update', { redirectId, isEnabled: false });
  const listed = (await call(bare, 'redirects_list')).data?.redirects as
    { id: string; toPath: string; statusCode: number; isEnabled: boolean }[] | undefined;
  const mine = listed?.find((row) => row.id === redirectId);
  const removed = await call(broad, 'redirect_delete', { redirectId });
  const gone = (await call(bare, 'redirects_list')).data?.redirects as { id: string }[];
  check(
    '21.10 redirects: create, a duplicate source is refused, update, switch off, delete',
    redirect.ok &&
      !sameFrom.ok &&
      retarget.ok &&
      disabled.ok &&
      mine?.toPath === '/mcp-nieuwer' &&
      mine.statusCode === 302 &&
      mine.isEnabled === false &&
      removed.ok &&
      !gone.some((row) => row.id === redirectId),
    sameFrom.message.slice(0, 70),
  );

  const offering = await call(broad, 'offering_save', {
    content: { title: 'MCP zelftest aanbod', summary: 'Een aanbod voor de zelftest.' },
    settings: {
      isListed: false,
      bookingMode: 'enquiry',
      variantMode: 'single',
      variants: [{ audience: 'all', priceCents: null }],
    },
  });
  const offeringId: string = offering.data?.id;
  const offeringEdit = await call(broad, 'offering_save', {
    offeringId,
    content: { summary: 'Aangepast door een agent.' },
  });
  const offeringRead = await call(bare, 'offering_get', { offeringId });
  const offeringList = (await call(bare, 'offerings_list')).data?.offerings as { id: string }[];
  const noConfirm = await call(broad, 'offering_delete', { offeringId });
  const offeringDeleted = await call(broad, 'offering_delete', { offeringId, confirm: true });
  const offeringGone = await call(bare, 'offering_get', { offeringId });
  check(
    '21.10 offer: offering_save creates (hidden) and updates, offering_get reads it back, offering_delete needs confirm and removes it',
    offering.ok &&
      offeringEdit.ok &&
      offeringRead.data?.content?.summary === 'Aangepast door een agent.' &&
      offeringRead.data.content.title === 'MCP zelftest aanbod' &&
      offeringList.some((entry) => entry.id === offeringId) &&
      !noConfirm.ok &&
      offeringDeleted.ok &&
      !offeringGone.ok,
    offering.message || noConfirm.message.slice(0, 60),
  );

  const location = await call(broad, 'location_create', {
    name: 'MCP testlocatie',
    city: 'Gent',
    postalCode: '9000',
  });
  const locationId: string = location.data?.id;
  undone.push(async () => {
    await db.delete(schema.cmsLocations).where(eq(schema.cmsLocations.id, locationId));
  });
  const renamed = await call(broad, 'location_update', { locationId, name: 'MCP testlocatie 2' });
  const deactivated = await call(broad, 'location_deactivate', { locationId });
  const allLocations = (await call(bare, 'locations_list', { includeInactive: true })).data
    ?.locations as { id: string; name: string; isActive: boolean }[];
  const ourLocation = allLocations?.find((entry) => entry.id === locationId);
  check(
    '21.10 locations: create, rename, deactivate; services_list reads',
    location.ok &&
      renamed.ok &&
      deactivated.ok &&
      ourLocation?.name === 'MCP testlocatie 2' &&
      ourLocation.isActive === false &&
      (await call(bare, 'services_list')).ok,
    location.message,
  );

  const provider = await call(broad, 'provider_create_for_user', {
    userId: fixtures.provider.id,
    displayName: 'MCP aanbieder',
  });
  const providerId: string = provider.data?.id;
  undone.push(async () => {
    await db.delete(schema.cmsProviders).where(eq(schema.cmsProviders.id, providerId));
  });
  const hours = await call(broad, 'provider_set_hours', {
    providerId,
    hours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }],
  });
  const overlap = await call(broad, 'provider_set_hours', {
    providerId,
    hours: [
      { weekday: 1, startMinute: 540, endMinute: 1020 },
      { weekday: 1, startMinute: 600, endMinute: 700 },
    ],
  });
  const profile = await call(broad, 'provider_update', {
    providerId,
    bio: 'Gemaakt door de zelftest.',
  });
  const asOwner = await call(broad, 'provider_get', { providerId });
  const asOther = await call(web, 'provider_get', { providerId });
  const providers = (await call(bare, 'providers_list')).data?.providers as { id: string }[];
  check(
    '21.10 providers: create for an existing account, hours (overlap refused), profile; contact data only with the "offer" scope',
    provider.ok &&
      hours.ok &&
      !overlap.ok &&
      profile.ok &&
      asOwner.ok &&
      asOwner.data.contact?.loginEmail === fixtures.provider.email &&
      asOwner.data.hours.length === 1 &&
      asOther.ok &&
      asOther.data.contact === undefined &&
      providers.some((entry) => entry.id === providerId),
    provider.message || overlap.message.slice(0, 60),
  );

  const bookings = await call(broad, 'bookings_list', { limit: 5 });
  const bookingsDenied = await call(web, 'bookings_list');
  const stats = await call(broad, 'booking_stats');
  const noBooking = await call(broad, 'booking_get', { bookingId: 'bestaat-niet' });
  const reviews = await call(broad, 'reviews_list');
  check(
    '21.10 bookings: listed only with the "bookings" scope (unknown tool without it); stats and reviews read; an unknown id is refused',
    bookings.ok &&
      Array.isArray(bookings.data.bookings) &&
      bookingsDenied.rpcError?.code === -32602 &&
      stats.ok &&
      reviews.ok &&
      !noBooking.ok,
    `${bookings.data?.count} bookings`,
  );

  const audit = await call(broad, 'audit_list', { limit: 100 });
  const entries = (audit.data?.entries ?? []) as { metadata: Record<string, unknown> | null }[];
  const users = await call(broad, 'users_list');
  const overview = await call(broad, 'site_overview');
  const tokens = await call(bare, 'copy_tokens_list');
  const mediaAlt = await call(web, 'media_update_alt', {
    mediaId: flow.mediaIds[0],
    alt: 'Nieuwe alt',
  });
  const mediaGone = await call(web, 'media_delete', { mediaId: flow.mediaIds[0] });
  const hidden = ((await call(bare, 'media_list')).data?.media ?? []) as { id: string }[];
  const mediaBack = await call(web, 'media_restore', { mediaId: flow.mediaIds[0] });
  const shown = ((await call(bare, 'media_list')).data?.media ?? []) as {
    id: string;
    alt: { nl?: string };
  }[];
  check(
    '21.10 media: alt text, soft delete and restore through tools',
    mediaAlt.ok &&
      mediaGone.ok &&
      !hidden.some((item) => item.id === flow.mediaIds[0]) &&
      mediaBack.ok &&
      shown.find((item) => item.id === flow.mediaIds[0])?.alt.nl === 'Nieuwe alt',
  );
  check(
    '21.10 insight: audit_list shows the agent entries; users_list has no hash or password field anywhere; site_overview, copy_tokens_list and analytics read',
    audit.ok &&
      entries.some((entry) => entry.metadata?.via === 'mcp') &&
      users.ok &&
      users.data.users.some((user: { email: string }) => user.email === admin.email) &&
      !/hash|password|secret/i.test(users.text) &&
      overview.ok &&
      overview.data.token.scopes.length === ALL_SCOPES.length &&
      tokens.ok &&
      tokens.data.tokens.length > 0 &&
      (await call(broad, 'analytics_overview')).ok,
    `${entries.length} audit entries`,
  );

  // Put the global state back (the tools did their part; this is the test's own tidying).
  const restore = await call(broad, 'setting_update', {
    key: 'booking',
    value: { minNoticeHours: booking0.minNoticeHours },
  });
  void restore;
  return { cleanup: undone };
}
