/**
 * Self-test section 21, parts 5 and 6 (`./mcp.mts`): the webmaster's whole job
 * done through tools only (draft, blocks, an uploaded image, SEO, publish,
 * check on the public reader, unpublish, delete), and the audit entries that
 * job leaves: the owner as actor, `metadata.via = 'mcp'`, the token and the
 * summary suffix, where the same kind of entry written from a browser session
 * carries none of it.
 */
import { minimalPng } from '../lib/mcp-selftest-checks.mjs';
import type { McpKit, Minted } from './mcp-kit.mjs';

const SLUG = 'selftest-mcp-flow';
const BROWSER_SLUG = 'selftest-mcp-browser';
const SCRIPT_HTML =
  '<p>Hallo <a href="javascript:alert(1)">klik hier</a> en <strong>vet</strong>.</p>' +
  '<script>alert(2)</script><p>Tweede alinea.</p>';

export type FlowResult = {
  /** Ids of the media items the flow uploaded (removed again by the caller). */
  mediaIds: string[];
};

export async function flowChecks(kit: McpKit): Promise<FlowResult> {
  const { check, db, admin, schema, call, mint } = kit;
  const { eq } = kit.orm;
  const { getPublishedPage } = await import('@/lib/cms/content');
  const repo = await import('@/lib/cms/repo');
  const web: Minted = await mint('selftest-webmaster', ['content', 'publish']);
  const auditIds = async () =>
    new Set(
      (await db.select({ id: schema.cmsAuditLog.id }).from(schema.cmsAuditLog)).map((r) => r.id),
    );
  const before = await auditIds();

  // --- 5. the webmaster flow, tools only ---------------------------------------------------------------
  const types = await call(web, 'block_types_list');
  const typeNames = ((types.data?.blockTypes ?? []) as { type: string }[]).map(
    (entry) => entry.type,
  );
  const richType = await call(web, 'block_type_get', { type: 'richText' });
  check(
    '21.5 block_types_list and block_type_get: the types, the data schema, the defaults and the rules',
    types.ok &&
      ['hero', 'richText', 'imageText'].every((type) => typeNames.includes(type)) &&
      richType.ok &&
      typeof richType.data.dataSchema === 'object' &&
      richType.data.defaultData !== undefined &&
      Array.isArray(richType.data.notes) &&
      richType.data.notes.length > 0,
    `${typeNames.length} types`,
  );

  const created = await call(web, 'page_create', { title: 'MCP zelftest', slug: SLUG });
  const pageId: string = created.data?.page?.id;
  const sameSlug = await call(web, 'page_create', { title: 'Nog een', slug: SLUG });
  const sameGroup = await call(web, 'page_create', {
    title: 'Nog een',
    slug: `${SLUG}-2`,
    translationGroup: SLUG,
  });
  check(
    '21.5 page_create makes a draft; the same slug or translation group is refused in Dutch',
    created.ok &&
      created.data.page.status === 'draft' &&
      created.data.page.path === `/${SLUG}` &&
      !sameSlug.ok &&
      sameSlug.message.startsWith('Er bestaat al een pagina') &&
      !sameGroup.ok &&
      sameGroup.message.startsWith('De vertaalgroep'),
    `${sameSlug.message} | ${sameGroup.message}`,
  );

  const heroData = {
    variant: 'pageHead',
    title: 'MCP zelftest',
    subtitle: 'Gemaakt door een agent.',
    primaryCta: { label: 'Maak een afspraak', href: '/afspraak', external: false },
  };
  const hero = await call(web, 'block_add', { pageId, type: 'hero', data: heroData });
  const unsafeHero = await call(web, 'block_add', {
    pageId,
    type: 'hero',
    data: { ...heroData, primaryCta: { label: 'Klik', href: 'javascript:alert(1)' } },
  });
  const afterRefusal = await call(web, 'page_get', { pageId });
  check(
    '21.5 block_add with data creates the block in one call; a javascript: link is refused and no block is left behind',
    hero.ok &&
      hero.data.block.data.title === 'MCP zelftest' &&
      !unsafeHero.ok &&
      unsafeHero.message.startsWith('Onveilige link') &&
      afterRefusal.data.blocks.length === 1,
    `${unsafeHero.message} (${afterRefusal.data?.blocks?.length} block)`,
  );

  const rich = await call(web, 'block_add', {
    pageId,
    type: 'richText',
    data: { variant: 'default', eyebrow: '', title: 'Tekst', html: SCRIPT_HTML },
  });
  const storedHtml: string = rich.data?.block?.data?.html ?? '';
  check(
    '21.5 rich text is sanitised on save: the script and its content are gone, the javascript: href is gone, safe markup stays',
    rich.ok &&
      !storedHtml.includes('<script') &&
      !storedHtml.includes('alert') &&
      !storedHtml.toLowerCase().includes('javascript:') &&
      storedHtml.includes('<strong>vet</strong>') &&
      storedHtml.includes('klik hier') &&
      storedHtml.includes('<p>Tweede alinea.</p>'),
    storedHtml.slice(0, 120),
  );

  const imageText = await call(web, 'block_add', {
    pageId,
    type: 'imageText',
    data: {
      variant: 'default',
      title: 'Verhaal',
      paragraphs: ['Bel ons op {{telefoon}}.'],
      imagePosition: 'left',
    },
  });
  const heroId: string = hero.data?.block?.id;
  const richId: string = rich.data?.block?.id;
  const imageTextId: string = imageText.data?.block?.id;
  const heroUpdate = await call(web, 'block_update', {
    blockId: heroId,
    data: { ...heroData, title: 'MCP zelftest, bijgewerkt' },
  });
  const badUpdate = await call(web, 'block_update', { blockId: heroId, data: { title: '' } });
  check(
    '21.5 block_update replaces the data; an invalid replacement is refused and the stored block stays',
    imageText.ok &&
      heroUpdate.ok &&
      heroUpdate.data.block.data.title === 'MCP zelftest, bijgewerkt' &&
      !badUpdate.ok &&
      (await call(web, 'page_get', { pageId })).data.blocks[0].data.title ===
        'MCP zelftest, bijgewerkt',
    badUpdate.message.slice(0, 80),
  );

  const reordered = await call(web, 'blocks_reorder', {
    pageId,
    orderedBlockIds: [richId, imageTextId, heroId],
  });
  const duplicate = await call(web, 'blocks_reorder', {
    pageId,
    orderedBlockIds: [richId, richId, heroId],
  });
  const order = ((await call(web, 'page_get', { pageId })).data?.blocks ?? []).map(
    (block: { type: string }) => block.type,
  );
  check(
    '21.5 blocks_reorder sets the order; a list with a duplicate id is refused and the order stays',
    reordered.ok && !duplicate.ok && order.join() === 'richText,imageText,hero',
    order.join(),
  );

  const png = minimalPng(2, 2);
  const upload = await call(web, 'media_upload', {
    filename: 'mcp-zelftest.png',
    dataBase64: png.toString('base64'),
    alt: 'Een rode testafbeelding',
  });
  const notBase64 = await call(web, 'media_upload', {
    filename: 'x.png',
    dataBase64: 'geen base64!',
  });
  const svg = await call(web, 'media_upload', {
    filename: 'x.svg',
    dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64'),
  });
  const mediaId: string = upload.data?.media?.id;
  check(
    '21.5 media_upload: a real PNG is stored and typed by its bytes; bad base64 and an SVG are refused',
    upload.ok &&
      upload.data.media.mimeType === 'image/png' &&
      upload.data.media.width === 2 &&
      upload.data.media.alt.nl === 'Een rode testafbeelding' &&
      !notBase64.ok &&
      !svg.ok &&
      svg.message.includes('SVG'),
    `${upload.data?.media?.mimeType} ${upload.data?.media?.width}x${upload.data?.media?.height}`,
  );

  const withImage = await call(web, 'block_update', {
    blockId: imageTextId,
    data: {
      ...imageText.data.block.data,
      image: { mediaId, url: null, alt: '', decorative: false },
    },
  });
  const seo = await call(web, 'page_update', {
    pageId,
    metaTitle: 'MCP zelftest | De Bikefit Studio',
    metaDescription: 'Een pagina die een agent heeft gemaakt.',
    ogImageMediaId: mediaId,
  });
  const unsafeCanonical = await call(web, 'page_update', {
    pageId,
    canonicalOverride: 'javascript:alert(1)',
  });
  const seoNow = (await call(web, 'page_get', { pageId })).data?.page?.seo;
  check(
    '21.5 the uploaded image goes into a block; page_update sets the SEO fields; a javascript: canonical is refused and changes nothing',
    withImage.ok &&
      withImage.data.block.data.image.mediaId === mediaId &&
      seo.ok &&
      seoNow?.metaTitle === 'MCP zelftest | De Bikefit Studio' &&
      seoNow?.ogImageMediaId === mediaId &&
      !unsafeCanonical.ok &&
      seoNow?.canonicalOverride === null,
    unsafeCanonical.message.slice(0, 80),
  );

  const liveBefore = await getPublishedPage('nl', SLUG);
  const publish = await call(web, 'page_publish', { pageId });
  const live = await getPublishedPage('nl', SLUG);
  const liveTypes = live?.snapshot.blocks.map((block) => block.type).join();
  const liveRich = live?.snapshot.blocks.find((block) => block.type === 'richText');
  const liveImage = live?.snapshot.blocks.find((block) => block.type === 'imageText');
  check(
    '21.5 page_publish: the page is live on the public reader (the one the site renders from) with the order, the sanitised text, the image and the SEO',
    liveBefore === null &&
      publish.ok &&
      publish.data.page.status === 'published' &&
      live !== null &&
      liveTypes === 'richText,imageText,hero' &&
      !JSON.stringify(liveRich?.data).includes('<script') &&
      JSON.stringify(liveRich?.data).includes('<strong>vet</strong>') &&
      (liveImage?.data as { image: { mediaId: string } }).image.mediaId === mediaId &&
      live.snapshot.seo.metaTitle === 'MCP zelftest | De Bikefit Studio' &&
      (await call(web, 'page_get', { pageId })).data.hasUnpublishedChanges === false,
    liveTypes ?? 'not live',
  );

  const unpublish = await call(web, 'page_unpublish', { pageId });
  const offline = await getPublishedPage('nl', SLUG);
  const deleted = await call(web, 'page_delete', { pageId, confirm: true });
  const rowsLeft = await db.select().from(schema.cmsPages).where(eq(schema.cmsPages.id, pageId));
  const blocksLeft = await db
    .select()
    .from(schema.cmsBlocks)
    .where(eq(schema.cmsBlocks.pageId, pageId));
  check(
    '21.5 page_unpublish takes it off the public reader; page_delete with confirm removes the page and its blocks',
    unpublish.ok &&
      unpublish.data.page.status === 'draft' &&
      offline === null &&
      deleted.ok &&
      rowsLeft.length === 0 &&
      blocksLeft.length === 0,
    `${rowsLeft.length} page, ${blocksLeft.length} blocks left`,
  );

  // --- 6. audit ---------------------------------------------------------------------------------------------
  const fresh = (await db.select().from(schema.cmsAuditLog)).filter((row) => !before.has(row.id));
  const meta = (row: (typeof fresh)[number]) => (row.metadata ?? {}) as Record<string, unknown>;
  const actions = new Set(fresh.map((row) => row.action));
  check(
    '21.6 the entries of the flow name the owner as actor, via "mcp", the token id and name, and carry the summary suffix',
    fresh.length >= 10 &&
      [
        'page.create',
        'block.add',
        'block.update',
        'block.reorder',
        'media.create',
        'page.update',
        'page.publish',
        'page.unpublish',
        'page.delete',
      ].every((action) => actions.has(action)) &&
      fresh.every(
        (row) =>
          row.userId === admin.id &&
          row.userEmail === admin.email &&
          meta(row).via === 'mcp' &&
          meta(row).apiTokenId === web.id &&
          meta(row).apiTokenName === web.name &&
          ((row.summary ?? '').endsWith(` (agent: ${web.name})`) ||
            row.summary === `agent: ${web.name}`),
      ),
    `${fresh.length} entries: ${[...actions].join(', ')}`,
  );

  // The same kinds of entry, written from a browser session.
  const browserBefore = await auditIds();
  let browserPageId = '';
  await kit.asSteppedUp(admin.id, async () => {
    const made = await repo.createPage({ slug: BROWSER_SLUG, title: 'Browser' });
    if (made.ok) browserPageId = made.data.id;
    await repo.deletePage(browserPageId);
  });
  const browserRows = (await db.select().from(schema.cmsAuditLog)).filter(
    (row) => !browserBefore.has(row.id),
  );
  const tokenCreated = (await db.select().from(schema.cmsAuditLog)).filter(
    (row) => row.action === 'api_token.create' && row.entityId === web.id,
  );
  check(
    '21.6 entries written by the browser session carry no via, token or suffix (page.create, page.delete, api_token.create)',
    browserRows.length === 2 &&
      browserRows.every(
        (row) =>
          meta(row).via === undefined &&
          meta(row).apiTokenId === undefined &&
          !(row.summary ?? '').includes('(agent:'),
      ) &&
      tokenCreated.length === 1 &&
      meta(tokenCreated[0]).via === undefined &&
      tokenCreated[0].summary === web.name,
    browserRows.map((row) => row.action).join(', '),
  );
  return { mediaIds: [mediaId] };
}
