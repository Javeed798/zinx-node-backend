import { randomUUID } from 'node:crypto';

import type { UnitOfWork } from '../sql/unit-of-work.js';

export type IdempotencyRecord = {
  fingerprint: string;
  status: 'in_progress' | 'completed';
  responseStatus: number | null;
  responseBody: unknown;
  lockedUntil: Date;
};

export type ClaimResult = { kind: 'acquired'; token: string } | { kind: 'existing'; record: IdempotencyRecord };

/**
 * Storage port for idempotency keys. `claim` is atomic: exactly one caller acquires a key.
 * `complete` and `release` are fenced by the claim token, so a request whose lease expired
 * (and was taken over) cannot overwrite the new owner's result.
 */
export interface IdempotencyStore {
  claim(scope: string, key: string, fingerprint: string, leaseMs: number, ttlMs: number): Promise<ClaimResult>;
  complete(scope: string, key: string, token: string, status: number, body: unknown): Promise<void>;
  release(scope: string, key: string, token: string): Promise<void>;
  purge(): Promise<number>;
}

export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly sql: UnitOfWork) {}

  async claim(scope: string, key: string, fingerprint: string, leaseMs: number, ttlMs: number, attempt = 0): Promise<ClaimResult> {
    const token = randomUUID();
    // Fresh keys insert; expired keys and abandoned claims (same body, lease lapsed) are taken over.
    const acquired = await this.sql.run((tx) =>
      tx.query(
        `INSERT INTO platform_idempotency_keys AS k (scope, key, fingerprint, claim_token, locked_until, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5 / 1000.0), now() + make_interval(secs => $6 / 1000.0))
         ON CONFLICT (scope, key) DO UPDATE
            SET fingerprint = EXCLUDED.fingerprint, status = 'in_progress', claim_token = EXCLUDED.claim_token,
                response_status = NULL, response_body = NULL, locked_until = EXCLUDED.locked_until,
                created_at = now(), expires_at = EXCLUDED.expires_at
          WHERE k.expires_at < now()
             OR (k.status = 'in_progress' AND k.locked_until < now() AND k.fingerprint = EXCLUDED.fingerprint)
         RETURNING 1`,
        [scope, key, fingerprint, token, leaseMs, ttlMs],
      ),
    );
    if (acquired.length) return { kind: 'acquired', token };
    const [row] = await this.sql.read((tx) =>
      tx.query<IdempotencyRecord>(
        `SELECT fingerprint, status, response_status AS "responseStatus", response_body AS "responseBody", locked_until AS "lockedUntil"
           FROM platform_idempotency_keys WHERE scope = $1 AND key = $2`,
        [scope, key],
      ),
    );
    // Deleted between the two statements (release by the owner): let the caller retry the claim.
    if (!row) {
      if (attempt >= 2) throw new Error('idempotency key claim kept racing');
      return this.claim(scope, key, fingerprint, leaseMs, ttlMs, attempt + 1);
    }
    return { kind: 'existing', record: { ...row, lockedUntil: new Date(row.lockedUntil) } };
  }

  async complete(scope: string, key: string, token: string, status: number, body: unknown): Promise<void> {
    await this.sql.run((tx) =>
      tx.query(
        `UPDATE platform_idempotency_keys SET status = 'completed', response_status = $4, response_body = $5::jsonb
          WHERE scope = $1 AND key = $2 AND claim_token = $3`,
        [scope, key, token, status, JSON.stringify(body ?? null)],
      ),
    );
  }

  async release(scope: string, key: string, token: string): Promise<void> {
    await this.sql.run((tx) => tx.query(`DELETE FROM platform_idempotency_keys WHERE scope = $1 AND key = $2 AND claim_token = $3`, [scope, key, token]));
  }

  async purge(): Promise<number> {
    const rows = await this.sql.run((tx) => tx.query(`DELETE FROM platform_idempotency_keys WHERE expires_at < now() RETURNING 1`));
    return rows.length;
  }
}

/** In-process store for tests and single-node tooling. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly rows = new Map<string, IdempotencyRecord & { token: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async claim(scope: string, key: string, fingerprint: string, leaseMs: number, ttlMs: number): Promise<ClaimResult> {
    const id = `${scope}\u0000${key}`;
    const row = this.rows.get(id);
    const now = this.now();
    const takeover = row && (row.expiresAt < now || (row.status === 'in_progress' && row.lockedUntil.getTime() < now && row.fingerprint === fingerprint));
    if (!row || takeover) {
      const token = randomUUID();
      this.rows.set(id, { fingerprint, status: 'in_progress', responseStatus: null, responseBody: null, lockedUntil: new Date(now + leaseMs), token, expiresAt: now + ttlMs });
      return { kind: 'acquired', token };
    }
    const { token: _token, expiresAt: _expiresAt, ...record } = row;
    return { kind: 'existing', record };
  }

  async complete(scope: string, key: string, token: string, status: number, body: unknown): Promise<void> {
    const row = this.rows.get(`${scope}\u0000${key}`);
    if (row?.token === token) Object.assign(row, { status: 'completed', responseStatus: status, responseBody: structuredClone(body ?? null) });
  }

  async release(scope: string, key: string, token: string): Promise<void> {
    const id = `${scope}\u0000${key}`;
    if (this.rows.get(id)?.token === token) this.rows.delete(id);
  }

  async purge(): Promise<number> {
    let n = 0;
    for (const [id, row] of this.rows) if (row.expiresAt < this.now() && this.rows.delete(id)) n += 1;
    return n;
  }
}
