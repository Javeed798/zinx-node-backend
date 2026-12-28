import type { AddressInfo } from 'node:net';

import express from 'express';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AppConfig } from '../../src/config/app-config.js';
import { fromDatabaseError } from '../../src/errors/database-error.js';
import { ErrorHandlerMiddleware } from '../../src/middleware/error-handler.middleware.js';
import { silentLogger } from '../supply/harness.js';
import { useTestDatabase } from '../test-database.js';

const url = useTestDatabase();
let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: url, max: 4 });
});
afterAll(async () => {
  await pool?.end();
});

/** Runs `fn` and returns the error Postgres raised. */
async function pgError(fn: (c: pg.PoolClient) => Promise<unknown>): Promise<unknown> {
  const c = await pool.connect();
  try {
    await fn(c);
  } catch (error) {
    return error;
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
  throw new Error('expected a database error');
}

describe('fromDatabaseError', () => {
  it('ignores non-database errors', () => {
    expect(fromDatabaseError(new Error('x'))).toBeNull();
    expect(fromDatabaseError({ code: 'ITEM_NOT_FOUND' })).toBeNull();
    expect(fromDatabaseError(null)).toBeNull();
  });

  it('maps a real statement timeout and lock timeout to retryable 503s', async () => {
    const timeout = await pgError(async (c) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL statement_timeout = 50`);
      await c.query('SELECT pg_sleep(1)');
    });
    expect(fromDatabaseError(timeout)).toMatchObject({ code: 'DB_TIMEOUT', statusCode: 503, details: { retryable: true } });

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(424242)`);
      const busy = await pgError(async (c) => {
        await c.query('BEGIN');
        await c.query(`SET LOCAL lock_timeout = 50`);
        // Advisory lock waits honour lock_timeout like row locks do.
        await c.query(`SELECT pg_advisory_xact_lock(424242)`);
      });
      expect(fromDatabaseError(busy)).toMatchObject({ code: 'DB_BUSY', statusCode: 503 });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('maps a real deadlock to a retryable 503', async () => {
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      for (const c of [a, b]) await c.query('BEGIN');
      await a.query('SELECT pg_advisory_xact_lock(1001)');
      await b.query('SELECT pg_advisory_xact_lock(1002)');
      const results = await Promise.allSettled([a.query('SELECT pg_advisory_xact_lock(1002)'), b.query('SELECT pg_advisory_xact_lock(1001)')]);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(failed).toBeDefined();
      expect(fromDatabaseError(failed!.reason)).toMatchObject({ code: 'DB_DEADLOCK', statusCode: 503 });
    } finally {
      for (const c of [a, b]) {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
  });

  it('maps integrity violations to 409/422 without leaking schema names', async () => {
    const dup = await pgError(async (c) => {
      await c.query('BEGIN');
      await c.query(`CREATE TEMP TABLE t_dup (k text CONSTRAINT t_dup_secret_key UNIQUE) ON COMMIT DROP`);
      await c.query(`INSERT INTO t_dup VALUES ('a'), ('a')`);
    });
    const mapped = fromDatabaseError(dup)!;
    expect(mapped).toMatchObject({ code: 'DUPLICATE', statusCode: 409 });
    expect(JSON.stringify({ message: mapped.message, details: mapped.details })).not.toContain('t_dup');

    const check = await pgError(async (c) => {
      await c.query('BEGIN');
      await c.query(`CREATE TEMP TABLE t_chk (n int CHECK (n > 0)) ON COMMIT DROP`);
      await c.query(`INSERT INTO t_chk VALUES (0)`);
    });
    expect(fromDatabaseError(check)).toMatchObject({ code: 'CONSTRAINT_VIOLATION', statusCode: 422 });
  });
});

describe('error handler', () => {
  it('answers a database timeout with 503, Retry-After and a problem body', async () => {
    const timeout = await pgError(async (c) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL statement_timeout = 20`);
      await c.query('SELECT pg_sleep(1)');
    });
    const app = express();
    app.get('/boom', () => {
      throw timeout;
    });
    app.use(new ErrorHandlerMiddleware(silentLogger, { isProduction: true } as AppConfig).handler);
    const server = app.listen(0);
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/boom`);
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.headers.get('content-type')).toContain('application/problem+json');
      const body = (await res.json()) as { code: string; detail: string };
      expect(body.code).toBe('DB_TIMEOUT');
      // Production hides 5xx details, so no SQL text or internals reach the client.
      expect(body.detail).toBe('An unexpected error occurred');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
