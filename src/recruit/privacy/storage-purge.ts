import type { Logger } from '../../common/logger.js';
import { type BackoffPolicy, exponentialBackoff } from '../../platform/jobs/backoff.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';

export interface FileRemover {
  remove(storageKey: string): Promise<void>;
}

const PURGE_BACKOFF: BackoffPolicy = { baseMs: 5 * 60_000, capMs: 24 * 3_600_000, jitter: 0.2 };

/**
 * Deferred, reference-checked deletion of stored files.
 *
 * Callers enqueue keys inside their transaction (so a rolled-back erasure deletes nothing).
 * The drain deletes a file only when no live row still points at it. A candidate's portal
 * resume can be referenced by applications at several employers, so a key is garbage only
 * once every reference is gone. Keys that are still referenced are dropped from the queue;
 * whoever releases the last reference enqueues them again.
 */
export class StoragePurgeQueue {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly files: FileRemover,
    private readonly logger: Logger,
  ) {}

  async enqueue(tx: SqlExecutor, keys: readonly string[], reason: string): Promise<void> {
    const unique = [...new Set(keys.filter(Boolean))];
    if (!unique.length) return;
    await tx.query(
      `INSERT INTO ats_storage_purge (storage_key, reason) SELECT k, $2 FROM unnest($1::text[]) AS k
       ON CONFLICT (storage_key) DO UPDATE SET next_attempt_at = LEAST(ats_storage_purge.next_attempt_at, now())`,
      [unique, reason.slice(0, 200)],
    );
  }

  async drain(limit = 50): Promise<{ purged: number; kept: number; failed: number }> {
    const claimed = await this.sql.run((tx) =>
      tx.query<{ key: string; attempts: number; referenced: boolean }>(
        `UPDATE ats_storage_purge p SET attempts = p.attempts + 1, next_attempt_at = now() + interval '10 minutes'
          WHERE p.storage_key IN (
                SELECT storage_key FROM ats_storage_purge WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING p.storage_key AS key, p.attempts,
                  EXISTS (
                    SELECT 1 FROM ats_resumes r
                     WHERE r.storage_key = p.storage_key
                       AND (r.deleted_at IS NULL
                            OR EXISTS (SELECT 1 FROM ats_applications a
                                        WHERE a.resume_id = r.id
                                           OR a.documents @> jsonb_build_array(jsonb_build_object('id', r.id::text))))
                  ) AS referenced`,
        [limit],
      ),
    );
    const result = { purged: 0, kept: 0, failed: 0 };
    for (const row of claimed) {
      if (row.referenced) {
        await this.sql.run((tx) => tx.query(`DELETE FROM ats_storage_purge WHERE storage_key = $1`, [row.key]));
        result.kept += 1;
        continue;
      }
      try {
        await this.files.remove(row.key);
        await this.sql.run(async (tx) => {
          await tx.query(`UPDATE ats_resumes SET parsed = NULL, parsed_text = NULL WHERE storage_key = $1 AND deleted_at IS NOT NULL`, [row.key]);
          await tx.query(`DELETE FROM ats_storage_purge WHERE storage_key = $1`, [row.key]);
        });
        result.purged += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.sql.run((tx) =>
          tx.query(`UPDATE ats_storage_purge SET last_error = $2, next_attempt_at = now() + ($3::int * interval '1 millisecond') WHERE storage_key = $1`, [
            row.key,
            message.slice(0, 500),
            exponentialBackoff(row.attempts, PURGE_BACKOFF),
          ]),
        );
        this.logger.warn({ err: message, attempts: row.attempts }, 'recruit: stored file purge failed');
        result.failed += 1;
      }
    }
    return result;
  }
}
