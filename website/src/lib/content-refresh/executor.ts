/**
 * How the engine talks to a database: `ContentSql`, one abstraction over the
 * two drivers, so the engine itself (`./engine.ts`) knows neither of them and
 * the self-test can drive the REAL engine with two PGlite databases.
 *
 *  - `query`   one statement, its rows;
 *  - `atomic`  a list of statements as ONE transaction: all or nothing. On
 *              neon-http that is `sql.transaction([...])`, a single HTTP request
 *              that Neon runs in one transaction (the HTTP driver cannot hold an
 *              interactive one); on PGlite a real `transaction()`. The result is
 *              the rows of every statement, in order. With `snapshot` the
 *              transaction is READ ONLY and REPEATABLE READ (one consistent view
 *              of the source across all its statements).
 *
 * The app's own database is reached through the client its Drizzle instance
 * already holds (`$client`): no second pool. The source is a separate client
 * built from `CONTENT_SOURCE_DATABASE_URL`, and every statement sent to it is
 * checked to be a plain SELECT before it leaves ({@link readOnlySource}), on
 * top of what the read-only login can do anyway.
 *
 * Not `server-only`: the self-test loads this module.
 */
import { neon } from '@neondatabase/serverless';
import type { SqlParam, SqlRow, SqlStatement } from './sql-types';

export type AtomicOptions = { snapshot?: boolean };

export type ContentSql = {
  query(text: string, params?: readonly SqlParam[]): Promise<SqlRow[]>;
  atomic(statements: readonly SqlStatement[], options?: AtomicOptions): Promise<SqlRow[][]>;
};

// --- neon-http --------------------------------------------------------------

/** The part of `neon()`'s query function used here (`@neondatabase/serverless` 1.x). */
export type NeonClient = {
  query(text: string, params?: unknown[]): PromiseLike<SqlRow[]>;
  transaction(
    queries: PromiseLike<SqlRow[]>[],
    options?: { isolationLevel?: 'RepeatableRead'; readOnly?: boolean },
  ): Promise<SqlRow[][]>;
};

/**
 * Library facts this relies on (read from `@neondatabase/serverless` 1.1.0, not
 * run against Neon): `client.query(text, params)` returns a lazy query object
 * that must NOT be awaited when it goes into `transaction([...])`, which POSTs
 * every query in ONE request and runs them in one transaction (an error in any
 * statement rolls all back and rejects with the server's message). A string
 * parameter is sent as is; a Buffer would be hex-encoded (twice the size), so
 * bytes go as base64 text. The response carries every statement's rows.
 */
export function neonContentSql(client: NeonClient): ContentSql {
  return {
    async query(text, params = []) {
      return await client.query(text, [...params]);
    },
    async atomic(statements, options) {
      if (statements.length === 0) return [];
      const queries = statements.map((s) => client.query(s.text, [...s.params]));
      return await client.transaction(
        queries,
        options?.snapshot ? { isolationLevel: 'RepeatableRead', readOnly: true } : undefined,
      );
    },
  };
}

// --- PGlite -----------------------------------------------------------------

/** The part of a PGlite transaction used here. */
export type PgliteTransaction = {
  query(text: string, params?: unknown[]): Promise<{ rows: SqlRow[] }>;
  exec(text: string): Promise<unknown>;
};

/** The part of a PGlite instance used here (a `PGlite` satisfies it). */
export type PgliteClient = PgliteTransaction & {
  transaction<T>(callback: (tx: PgliteTransaction) => Promise<T>): Promise<T>;
};

export function pgliteContentSql(client: PgliteClient): ContentSql {
  return {
    async query(text, params = []) {
      return (await client.query(text, [...params])).rows;
    },
    async atomic(statements, options) {
      if (statements.length === 0) return [];
      return await client.transaction(async (tx) => {
        if (options?.snapshot) {
          await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        }
        const results: SqlRow[][] = [];
        for (const s of statements) results.push((await tx.query(s.text, [...s.params])).rows);
        return results;
      });
    },
  };
}

// --- the app's database -----------------------------------------------------

/**
 * The executor for the app's own database: the Drizzle instance's client
 * (`$client`: the `neon()` function, or the PGlite instance).
 */
export function contentSqlForDatabase(db: object, driver: 'neon-http' | 'pglite'): ContentSql {
  const client = (db as { $client?: unknown }).$client;
  if (!client || (typeof client !== 'object' && typeof client !== 'function')) {
    throw new Error('content-refresh: no database client');
  }
  return driver === 'neon-http'
    ? neonContentSql(client as NeonClient)
    : pgliteContentSql(client as PgliteClient);
}

/** The executor for production: a separate client, used for reads only. */
export function sourceContentSql(connectionString: string): ContentSql {
  return readOnlySource(neonContentSql(neon(connectionString) as unknown as NeonClient));
}

// --- the source is only ever read ---------------------------------------------

const PLAIN_SELECT = /^\s*select\s/i;
/**
 * Words no query for the source contains (`./sql-read.ts`, `./sql-hash.ts`),
 * as whole words: `SELECT … INTO` creates a table, the others write, define or
 * move a sequence. Column names such as `updated_at` and `deleted_at` are
 * other words and pass.
 */
const WRITE_WORD =
  /\b(into|insert|update|delete|truncate|drop|alter|create|grant|revoke|copy|merge|call|nextval|setval)\b/i;

/** Thrown (before anything is sent) when a statement for the source is not a plain SELECT. */
export class SourceWriteRefused extends Error {
  constructor() {
    super('content-refresh: only SELECT statements may be sent to the source');
    this.name = 'SourceWriteRefused';
  }
}

function assertSelect(statement: { text: string }): void {
  // One statement, a SELECT: no `;` chaining, no data-modifying CTE, no `INTO`, no locking clause.
  if (
    !PLAIN_SELECT.test(statement.text) ||
    statement.text.includes(';') ||
    WRITE_WORD.test(statement.text) ||
    /\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(statement.text)
  ) {
    throw new SourceWriteRefused();
  }
}

/** Wraps an executor so that anything but a plain SELECT throws before it is sent. */
export function readOnlySource(inner: ContentSql): ContentSql {
  return {
    async query(text, params) {
      assertSelect({ text });
      return await inner.query(text, params);
    },
    async atomic(statements, options) {
      for (const s of statements) assertSelect(s);
      return await inner.atomic(statements, options);
    },
  };
}

/** The message of a thrown value, for matching a fixed code; never logged or shown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '';
}
