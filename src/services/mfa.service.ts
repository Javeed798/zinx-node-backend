import { createHash, randomBytes } from 'node:crypto';

import type { RedisClient } from '../cache/redis-client.js';
import type { Clock } from '../common/clock.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { RateLimitError } from '../errors/rate-limit-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { hashToken, randomToken } from '../security/token-hash.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../security/totp.js';
import type { Actor } from '../types/actor.js';
import { decryptJson, encryptJson } from './automation-crypto.js';

const ISSUER = 'Holqen';
const RECOVERY_CODES = 10;
const CHALLENGE_TTL_SECONDS = 300;
const CHALLENGE_MAX_ATTEMPTS = 5;
const USER_MAX_FAILURES = 10;
const USER_LOCK_SECONDS = 900;

type MfaRow = {
  userId: string;
  secretEnc: string;
  enabledAt: Date | null;
  lastUsedStep: string | null;
  recoveryHashes: string[];
};

export type MfaChallenge = {
  readonly userId: string;
  readonly enrollment: boolean;
};

export type MfaStatus = {
  enabled: boolean;
  pendingSetup: boolean;
  recoveryCodesRemaining: number;
  enabledAt: string | null;
};

export type MfaSecret = { secret: string; otpauthUrl: string };

/** TOTP authenticators, recovery codes and the short-lived sign-in challenges that sit between password and session. */
export class MfaService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly redis: RedisClient,
    private readonly clock: Clock,
    private readonly secretKey: string,
  ) {}

  async isEnabled(userId: string): Promise<boolean> {
    const row = await this.sql.read((tx) => this.find(tx, userId));
    return row?.enabledAt != null;
  }

  async status(userId: string): Promise<MfaStatus> {
    const row = await this.sql.read((tx) => this.find(tx, userId));
    return {
      enabled: row?.enabledAt != null,
      pendingSetup: row !== null && row.enabledAt === null,
      recoveryCodesRemaining: row?.enabledAt ? row.recoveryHashes.length : 0,
      enabledAt: row?.enabledAt ? new Date(row.enabledAt).toISOString() : null,
    };
  }

  /** Starts (or restarts) setup with a fresh secret. An enabled authenticator must be turned off first. */
  async beginSetup(userId: string, email: string): Promise<MfaSecret> {
    const secret = newTotpSecret();
    await this.sql.run(async (tx) => {
      const existing = await this.find(tx, userId, true);
      if (existing?.enabledAt) {
        throw new ConflictError('MFA_ALREADY_ENABLED', 'Two-factor sign-in is already on. Turn it off before setting up a new device');
      }
      await tx.query(
        `INSERT INTO core_user_mfa (user_id, secret_enc, enabled_at, last_used_step, recovery_hashes)
         VALUES ($1, $2, NULL, NULL, '{}')
         ON CONFLICT (user_id) DO UPDATE
           SET secret_enc = EXCLUDED.secret_enc, enabled_at = NULL, last_used_step = NULL, recovery_hashes = '{}', updated_at = now()`,
        [userId, this.seal(secret)],
      );
    });
    return { secret, otpauthUrl: otpauthUrl(secret, email, ISSUER) };
  }

  /** Confirms the pending secret with a first code and returns the one-time recovery codes. */
  async confirmSetup(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    return this.sql.run(async (tx) => {
      const row = await this.find(tx, userId, true);
      if (row === null) throw new ConflictError('MFA_NOT_STARTED', 'Start two-factor setup first');
      if (row.enabledAt) throw new ConflictError('MFA_ALREADY_ENABLED', 'Two-factor sign-in is already on');
      const step = verifyTotp(this.open(row.secretEnc), code, this.clock.now());
      if (step === null) throw new AuthenticationError('MFA_INVALID_CODE', 'That code is not valid. Check the time on your device and try again');
      const codes = newRecoveryCodes();
      await tx.query(
        `UPDATE core_user_mfa SET enabled_at = now(), last_used_step = $2, recovery_hashes = $3, updated_at = now() WHERE user_id = $1`,
        [userId, step, codes.map((c) => this.hashRecovery(c))],
      );
      return { recoveryCodes: codes };
    });
  }

  /** Checks a TOTP code (or a recovery code, which is then spent). Codes cannot be replayed. */
  async verify(userId: string, input: { code?: string; recoveryCode?: string }): Promise<{ usedRecoveryCode: boolean }> {
    return this.sql.run(async (tx) => {
      const row = await this.find(tx, userId, true);
      if (!row?.enabledAt) throw new ConflictError('MFA_NOT_ENABLED', 'Two-factor sign-in is not on for this account');
      if (input.code) {
        const step = verifyTotp(this.open(row.secretEnc), input.code, this.clock.now());
        if (step === null || (row.lastUsedStep !== null && step <= Number(row.lastUsedStep))) {
          throw new AuthenticationError('MFA_INVALID_CODE', 'That code is not valid');
        }
        await tx.query(`UPDATE core_user_mfa SET last_used_step = $2, updated_at = now() WHERE user_id = $1`, [userId, step]);
        return { usedRecoveryCode: false };
      }
      if (input.recoveryCode) {
        const hash = this.hashRecovery(input.recoveryCode);
        if (!row.recoveryHashes.includes(hash)) throw new AuthenticationError('MFA_INVALID_CODE', 'That recovery code is not valid');
        await tx.query(
          `UPDATE core_user_mfa SET recovery_hashes = array_remove(recovery_hashes, $2), updated_at = now() WHERE user_id = $1`,
          [userId, hash],
        );
        return { usedRecoveryCode: true };
      }
      throw new AuthenticationError('MFA_INVALID_CODE', 'Enter the code from your authenticator app');
    });
  }

  async regenerateRecoveryCodes(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    await this.verify(userId, { code });
    const codes = newRecoveryCodes();
    await this.sql.run((tx) =>
      tx.query(`UPDATE core_user_mfa SET recovery_hashes = $2, updated_at = now() WHERE user_id = $1`, [userId, codes.map((c) => this.hashRecovery(c))]),
    );
    return { recoveryCodes: codes };
  }

  async disable(userId: string): Promise<void> {
    await this.sql.run((tx) => tx.query(`DELETE FROM core_user_mfa WHERE user_id = $1`, [userId]));
  }

  /** Org admins clear a colleague's authenticator when they lose their device. */
  async resetForUser(actor: Actor, userId: string): Promise<void> {
    if (!actor.isOrgAdmin && !actor.isSuper) {
      throw new AuthorizationError('FORBIDDEN', 'Only organization admins can reset two-factor sign-in');
    }
    await this.sql.run(async (tx) => {
      const rows = await tx.query<{ organizationId: string | null }>(
        `SELECT organization_id AS "organizationId" FROM core_users WHERE id = $1 AND deleted_at IS NULL`,
        [userId],
      );
      const target = rows[0];
      if (!target || (!actor.isSuper && target.organizationId !== actor.organizationId)) throw new NotFoundError('User', userId);
      await tx.query(`DELETE FROM core_user_mfa WHERE user_id = $1`, [userId]);
    });
  }

  async openChallenge(challenge: MfaChallenge): Promise<string> {
    const token = randomToken();
    await this.redis.set(this.challengeKey(token), JSON.stringify({ ...challenge, attempts: 0 }), CHALLENGE_TTL_SECONDS);
    return token;
  }

  get challengeTtlSeconds(): number {
    return CHALLENGE_TTL_SECONDS;
  }

  async readChallenge(token: string): Promise<MfaChallenge> {
    const raw = await this.redis.get(this.challengeKey(token));
    if (raw === null) throw new AuthenticationError('MFA_CHALLENGE_EXPIRED', 'Your sign-in expired. Enter your password again');
    const parsed = JSON.parse(raw) as MfaChallenge & { attempts: number };
    const failures = Number((await this.redis.get(this.failureKey(parsed.userId))) ?? 0);
    if (failures >= USER_MAX_FAILURES) {
      await this.redis.del(this.challengeKey(token));
      throw new RateLimitError('MFA_LOCKED', 'Too many wrong codes. Try again in 15 minutes');
    }
    if (parsed.attempts >= CHALLENGE_MAX_ATTEMPTS) {
      await this.redis.del(this.challengeKey(token));
      throw new RateLimitError('MFA_TOO_MANY_ATTEMPTS', 'Too many wrong codes. Enter your password again');
    }
    return { userId: parsed.userId, enrollment: parsed.enrollment };
  }

  async failChallenge(token: string): Promise<void> {
    const raw = await this.redis.get(this.challengeKey(token));
    if (raw === null) return;
    const parsed = JSON.parse(raw) as MfaChallenge & { attempts: number };
    await this.redis.set(this.challengeKey(token), JSON.stringify({ ...parsed, attempts: parsed.attempts + 1 }), CHALLENGE_TTL_SECONDS);
    await this.redis.incr(this.failureKey(parsed.userId), USER_LOCK_SECONDS);
  }

  async closeChallenge(token: string): Promise<void> {
    await this.redis.del(this.challengeKey(token));
  }

  private failureKey(userId: string): string {
    return `znx:mfa:fail:${userId}`;
  }

  private challengeKey(token: string): string {
    return `znx:mfa:challenge:${hashToken(token)}`;
  }

  private async find(tx: SqlExecutor, userId: string, lock = false): Promise<MfaRow | null> {
    const rows = await tx.query<MfaRow>(
      `SELECT user_id AS "userId", secret_enc AS "secretEnc", enabled_at AS "enabledAt",
              last_used_step::text AS "lastUsedStep", recovery_hashes AS "recoveryHashes"
         FROM core_user_mfa WHERE user_id = $1${lock ? ' FOR UPDATE' : ''}`,
      [userId],
    );
    return rows[0] ?? null;
  }

  private seal(secret: string): string {
    return encryptJson(this.secretKey, { secret });
  }

  private open(blob: string): string {
    return String(decryptJson(this.secretKey, blob).secret);
  }

  private hashRecovery(code: string): string {
    const normalised = code.toLowerCase().replace(/[^a-z0-9]/g, '');
    return createHash('sha256').update(`${this.secretKey}:${normalised}`).digest('hex');
  }
}

function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => {
    const raw = randomBytes(5).toString('hex');
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
}
