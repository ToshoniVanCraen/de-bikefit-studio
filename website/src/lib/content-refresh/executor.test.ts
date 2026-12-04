import { describe, expect, it } from 'vitest';
import {
  SourceWriteRefused,
  contentSqlForDatabase,
  errorMessage,
  neonContentSql,
  pgliteContentSql,
  readOnlySource,
  type ContentSql,
  type NeonClient,
  type PgliteClient,
} from './executor';

/** A fake `neon()`: queries are lazy objects (never awaited when they go into a transaction). */
function fakeNeon() {
  const sent: { text: string; params: unknown[] }[] = [];
  const transactions: { queries: unknown[]; options: unknown }[] = [];
  let singleCalls = 0;
  const client: NeonClient = {
    query(text, params = []) {
      const q = {
        text,
        params,
        then: (resolve: (rows: unknown) => unknown) => {
          singleCalls++;
          sent.push({ text, params });
          return Promise.resolve([{ ok: 1 }]).then(resolve);
        },
      };
      return q as unknown as PromiseLike<never>;
    },
    async transaction(queries, options) {
      transactions.push({ queries, options });
      return queries.map(() => [{ ok: 2 }]);
    },
  };
  return { client, sent, transactions, singleCalls: () => singleCalls };
}

describe('neon-http executor', () => {
  it('sends a batch as ONE transaction without running the queries one by one', async () => {
    const fake = fakeNeon();
    const sql = neonContentSql(fake.client);
    const results = await sql.atomic([
      { text: 'SELECT $1::int', params: [1] },
      { text: 'SELECT 2', params: [] },
    ]);
    expect(results).toEqual([[{ ok: 2 }], [{ ok: 2 }]]);
    expect(fake.transactions).toHaveLength(1);
    expect(fake.transactions[0]!.queries).toHaveLength(2);
    expect(fake.singleCalls()).toBe(0); // lazy: only the transaction request ran them
    expect(fake.transactions[0]!.options).toBeUndefined();
  });

  it('asks for a read-only repeatable-read snapshot when told to', async () => {
    const fake = fakeNeon();
    await neonContentSql(fake.client).atomic([{ text: 'SELECT 1', params: [] }], {
      snapshot: true,
    });
    expect(fake.transactions[0]!.options).toEqual({
      isolationLevel: 'RepeatableRead',
      readOnly: true,
    });
  });

  it('runs a single query directly, and an empty batch not at all', async () => {
    const fake = fakeNeon();
    const sql = neonContentSql(fake.client);
    expect(await sql.query('SELECT $1', ['a'])).toEqual([{ ok: 1 }]);
    expect(fake.sent).toEqual([{ text: 'SELECT $1', params: ['a'] }]);
    expect(await sql.atomic([])).toEqual([]);
    expect(fake.transactions).toHaveLength(0);
  });
});

describe('PGlite executor', () => {
  function fakePglite(failAt?: number) {
    const log: string[] = [];
    let committed = false;
    const tx = {
      async query(text: string) {
        log.push(text);
        if (failAt !== undefined && log.filter((t) => !t.startsWith('SET')).length - 1 === failAt)
          throw new Error('boom');
        return { rows: [{ text }] };
      },
      async exec(text: string) {
        log.push(text);
      },
    };
    const client: PgliteClient = {
      ...tx,
      async transaction(callback) {
        const result = await callback(tx);
        committed = true;
        return result;
      },
    };
    return { client, log, committed: () => committed };
  }

  it('runs the statements in order inside one transaction and returns every result', async () => {
    const fake = fakePglite();
    const results = await pgliteContentSql(fake.client).atomic([
      { text: 'A', params: [] },
      { text: 'B', params: [] },
    ]);
    expect(fake.log).toEqual(['A', 'B']);
    expect(results).toEqual([[{ text: 'A' }], [{ text: 'B' }]]);
    expect(fake.committed()).toBe(true);
  });

  it('a failing statement rejects the batch and does not commit', async () => {
    const fake = fakePglite(1);
    await expect(
      pgliteContentSql(fake.client).atomic([
        { text: 'A', params: [] },
        { text: 'B', params: [] },
        { text: 'C', params: [] },
      ]),
    ).rejects.toThrow('boom');
    expect(fake.committed()).toBe(false);
    expect(fake.log).not.toContain('C');
  });

  it('puts the snapshot setting before the first statement', async () => {
    const fake = fakePglite();
    await pgliteContentSql(fake.client).atomic([{ text: 'A', params: [] }], { snapshot: true });
    expect(fake.log[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  });
});

describe('the app database', () => {
  it('uses the client the Drizzle instance already holds, never a new one', async () => {
    const fake = fakeNeon();
    const sql = contentSqlForDatabase({ $client: fake.client }, 'neon-http');
    await sql.atomic([{ text: 'SELECT 1', params: [] }]);
    expect(fake.transactions).toHaveLength(1);
    expect(() => contentSqlForDatabase({}, 'neon-http')).toThrow();
  });
});

describe('the source is only ever read', () => {
  function recorder(): { inner: ContentSql; sent: string[] } {
    const sent: string[] = [];
    return {
      sent,
      inner: {
        async query(text) {
          sent.push(text);
          return [];
        },
        async atomic(statements) {
          statements.forEach((s) => sent.push(s.text));
          return statements.map(() => []);
        },
      },
    };
  }

  it('lets plain SELECTs through', async () => {
    const { inner, sent } = recorder();
    const sql = readOnlySource(inner);
    await sql.query('SELECT 1');
    await sql.atomic([{ text: '  select count(*) from content_export.cms_pages', params: [] }], {
      snapshot: true,
    });
    expect(sent).toHaveLength(2);
  });

  it.each([
    'DELETE FROM cms_pages',
    'INSERT INTO cms_pages VALUES (1)',
    'UPDATE cms_pages SET title = 1',
    'TRUNCATE cms_pages',
    'DROP VIEW content_export.cms_pages',
    'GRANT SELECT ON x TO y',
    'SELECT 1; DELETE FROM cms_pages',
    'WITH d AS (DELETE FROM cms_pages RETURNING 1) SELECT * FROM d',
    'SELECT * FROM cms_pages FOR UPDATE',
    'SELECT * FROM cms_pages for no key update',
    'SELECT * INTO copied FROM cms_pages',
    'select id into temp t from cms_pages',
    "SELECT nextval('some_seq')",
    'SELECT * FROM (SELECT 1) x WHERE EXISTS (SELECT 1) UNION SELECT 1 FROM x WHERE false AND (delete)',
    '',
  ])('refuses %j before anything is sent', async (text) => {
    const { inner, sent } = recorder();
    const sql = readOnlySource(inner);
    await expect(sql.query(text)).rejects.toBeInstanceOf(SourceWriteRefused);
    await expect(
      sql.atomic([
        { text: 'SELECT 1', params: [] },
        { text, params: [] },
      ]),
    ).rejects.toBeInstanceOf(SourceWriteRefused);
    expect(sent).toEqual([]);
  });
});

describe('errorMessage', () => {
  it('reads an Error message and nothing else', () => {
    expect(errorMessage(new Error('x'))).toBe('x');
    expect(errorMessage('x')).toBe('');
    expect(errorMessage(null)).toBe('');
  });
});
