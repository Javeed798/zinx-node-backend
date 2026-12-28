/**
 * Point integration tests at a dedicated database. Tests must never mutate the
 * application database used by local development or production.
 */
export function useTestDatabase(): string {
  const explicit = process.env.TEST_DATABASE_URL?.trim();
  const live = process.env.DATABASE_URL?.trim() ?? '';
  const url = explicit || rewriteToTestDatabase(live);

  if (!url) {
    throw new Error('TEST_DATABASE_URL or DATABASE_URL is required for tests');
  }
  if (
    live &&
    sameDatabase(url, live) &&
    !isTestDatabase(url) &&
    process.env.ALLOW_TEST_ON_APP_DATABASE !== 'true'
  ) {
    throw new Error('Refusing to run tests against the application database. Set TEST_DATABASE_URL.');
  }

  process.env.DATABASE_URL = url;
  if (process.env.TEST_MIGRATE_DATABASE_URL?.trim()) {
    process.env.MIGRATE_DATABASE_URL = process.env.TEST_MIGRATE_DATABASE_URL.trim();
  } else if (process.env.MIGRATE_DATABASE_URL) {
    process.env.MIGRATE_DATABASE_URL = rewriteToTestDatabase(process.env.MIGRATE_DATABASE_URL);
  } else {
    process.env.MIGRATE_DATABASE_URL = url;
  }
  return url;
}

function rewriteToTestDatabase(url: string): string {
  if (!url) return '';
  if (isTestDatabase(url)) return url;
  return url.replace(/\/zinx(\?|$)/, '/zinx_test$1');
}

function isTestDatabase(url: string): boolean {
  try {
    return new URL(url).pathname.replace(/\/$/, '') === '/zinx_test';
  } catch {
    return url.includes('/zinx_test');
  }
}

function sameDatabase(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.host === right.host && left.pathname === right.pathname;
  } catch {
    return a === b;
  }
}
