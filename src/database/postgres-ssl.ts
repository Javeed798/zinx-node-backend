/** RDS and other managed Postgres hosts typically require TLS. */
export function postgresSsl(): { rejectUnauthorized: boolean } | undefined {
  const flag = process.env.DATABASE_SSL?.trim().toLowerCase();
  if (flag === 'true' || flag === '1' || flag === 'require') {
    return { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' };
  }
  return undefined;
}
