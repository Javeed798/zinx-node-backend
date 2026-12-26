import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

export type SqlTable = { columns: string[]; rows: unknown[][] };
export type SqlRun = { ok: true; table: SqlTable; expected: SqlTable | null; timeMs: number } | { ok: false; error: string; timeMs: number };

const require = createRequire(import.meta.url);

/**
 * Executes inside a worker so a runaway query can be terminated. Each run gets a
 * fresh in-memory SQLite database built from the question's schema + seed.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const initSqlJs = require(workerData.modulePath);
(async () => {
  const started = Date.now();
  try {
    const SQL = await initSqlJs();
    const build = () => {
      const db = new SQL.Database();
      if (workerData.schema) db.exec(workerData.schema);
      if (workerData.seed) db.exec(workerData.seed);
      return db;
    };
    const last = (db, sql) => {
      const res = db.exec(sql);
      const tail = res[res.length - 1];
      return tail ? { columns: tail.columns, rows: tail.values.slice(0, workerData.maxRows) } : { columns: [], rows: [] };
    };
    const db = build();
    const table = last(db, workerData.query);
    db.close();
    let expected = null;
    if (workerData.expectedQuery) {
      const ref = build();
      expected = last(ref, workerData.expectedQuery);
      ref.close();
    }
    parentPort.postMessage({ ok: true, table, expected, timeMs: Date.now() - started });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err && err.message ? err.message : err), timeMs: Date.now() - started });
  }
})();
`;

export function runSql(input: { schema: string; seed: string; query: string; expectedQuery?: string | null; timeMs: number; maxRows?: number }): Promise<SqlRun> {
  return new Promise((resolve) => {
    const started = Date.now();
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        modulePath: require.resolve('sql.js'),
        schema: input.schema,
        seed: input.seed,
        query: input.query,
        expectedQuery: input.expectedQuery ?? null,
        maxRows: input.maxRows ?? 500,
      },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let done = false;
    const finish = (r: SqlRun) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `Query exceeded ${input.timeMs} ms`, timeMs: Date.now() - started }), input.timeMs + 1500);
    worker.on('message', (m: SqlRun) => finish(m));
    worker.on('error', (e: Error) => finish({ ok: false, error: e.message, timeMs: Date.now() - started }));
  });
}

const canon = (v: unknown) => (typeof v === 'number' && !Number.isInteger(v) ? Number(v.toFixed(6)) : v);

/** Result sets match when columns count and row values agree; column names are ignored. */
export function tablesMatch(actual: SqlTable, expected: SqlTable, orderMatters: boolean): boolean {
  if (actual.columns.length !== expected.columns.length || actual.rows.length !== expected.rows.length) return false;
  const key = (row: unknown[]) => JSON.stringify(row.map(canon));
  const a = actual.rows.map(key);
  const b = expected.rows.map(key);
  if (!orderMatters) {
    a.sort();
    b.sort();
  }
  return a.every((row, i) => row === b[i]);
}

export function renderTable(t: SqlTable): string {
  const lines = [t.columns.join('\t'), ...t.rows.map((r) => r.map((v) => (v === null ? 'NULL' : String(v))).join('\t'))];
  return lines.join('\n');
}
