import mysql from 'mysql2/promise';

export type MysqlCred = {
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

export function mysqlCredFromSecret(secret: Record<string, unknown> | null): MysqlCred | null {
  if (!secret || secret.type !== 'mysql') return null;
  const host = typeof secret.host === 'string' ? secret.host : '';
  const database = typeof secret.database === 'string' ? secret.database : '';
  const user = typeof secret.user === 'string' ? secret.user : '';
  if (!host || !database || !user) return null;
  return {
    host,
    port: typeof secret.port === 'number' ? secret.port : Number(secret.port ?? 3306),
    database,
    user,
    password: typeof secret.password === 'string' ? secret.password : '',
    ssl: secret.ssl === true,
  };
}

export async function runMysqlQuery(
  cred: MysqlCred,
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: unknown[]; rowCount: number }> {
  assertSafeQuery(sql);
  const conn = await mysql.createConnection({
    host: cred.host,
    port: cred.port,
    database: cred.database,
    user: cred.user,
    password: cred.password,
    ssl: cred.ssl ? { rejectUnauthorized: false } : undefined,
    connectTimeout: 10_000,
  });
  try {
    const [raw] = await conn.execute(sql, params as (string | number | null)[]);
    if (Array.isArray(raw)) {
      return { rows: raw as unknown[], rowCount: raw.length };
    }
    const header = raw as { affectedRows?: number };
    return { rows: [], rowCount: header.affectedRows ?? 0 };
  } finally {
    await conn.end().catch(() => undefined);
  }
}

export async function testMysqlConnection(cred: MysqlCred): Promise<void> {
  await runMysqlQuery(cred, 'SELECT 1 AS ok', []);
}
