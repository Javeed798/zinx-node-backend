import type { Logger } from '../../common/logger.js';
import type { SqlExecutor } from './sql-session.js';

/** Decorator: same SQL API, plus a slow-query warning. Parameters are not logged. */
export class LoggingSqlDecorator implements SqlExecutor {
  constructor(
    private readonly inner: SqlExecutor,
    private readonly logger: Logger,
    private readonly slowMs = 200,
  ) {}

  async query<T extends Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    const started = Date.now();
    try {
      const rows = await this.inner.query<T>(text, params);
      const ms = Date.now() - started;
      if (ms >= this.slowMs) {
        this.logger.warn({ ms, sql: compact(text) }, 'slow sql');
      }
      return rows;
    } catch (error) {
      this.logger.error(
        {
          ms: Date.now() - started,
          sql: compact(text),
          err: error instanceof Error ? error.message : String(error),
        },
        'sql failed',
      );
      throw error;
    }
  }
}

function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 180);
}
