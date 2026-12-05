import pg from 'pg';

export type PostgresCred = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean;
};

function assertSafeQuery(sql: string): void {
  const trimmed = sql.trim();
  if (!trimmed) throw new Error('SQL query is required');
  if (trimmed.includes(';')) throw new Error('Only a single SQL statement is allowed');
}

export async function runPostgresQuery(
  cred: PostgresCred,
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: unknown[]; rowCount: number }> {
  assertSafeQuery(sql);
  const client = new pg.Client({
    host: cred.host,
    port: cred.port,
    database: cred.database,
    user: cred.user,
    password: cred.password,
    ssl: cred.ssl ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    const result = await client.query(sql, params);
    return { rows: result.rows as unknown[], rowCount: result.rowCount ?? result.rows.length };
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function testPostgresConnection(cred: PostgresCred): Promise<void> {
  await runPostgresQuery(cred, 'SELECT 1 AS ok', []);
}
