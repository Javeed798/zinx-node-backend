import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import { hashToken, randomToken } from '../security/token-hash.js';

export class Session {
  private constructor(
    readonly id: string,
    readonly userId: string,
    private _refreshTokenHash: string,
    readonly userAgent: string | null,
    readonly ip: string | null,
    private _expiresAt: Date,
    private _revokedAt: Date | null,
    private _lastSeenAt: Date,
    readonly createdAt: Date,
  ) {}

  get refreshTokenHash(): string {
    return this._refreshTokenHash;
  }

  get expiresAt(): Date {
    return this._expiresAt;
  }

  get revokedAt(): Date | null {
    return this._revokedAt;
  }

  get lastSeenAt(): Date {
    return this._lastSeenAt;
  }

  get isRevoked(): boolean {
    return this._revokedAt !== null;
  }

  static open(
    input: {
      userId: string;
      userAgent?: string;
      ip?: string;
      ttlSeconds: number;
    },
    clock: Clock,
  ): { session: Session; refreshToken: string } {
    const now = clock.now();
    const refreshToken = randomToken();
    const session = new Session(
      randomUUID(),
      input.userId,
      hashToken(refreshToken),
      input.userAgent ?? null,
      input.ip ?? null,
      new Date(now.getTime() + input.ttlSeconds * 1000),
      null,
      now,
      now,
    );

    return { session, refreshToken };
  }

  static rehydrate(row: {
    id: string;
    userId: string;
    refreshTokenHash: string;
    userAgent: string | null;
    ip: string | null;
    expiresAt: Date;
    revokedAt: Date | null;
    lastSeenAt: Date;
    createdAt: Date;
  }): Session {
    return new Session(
      row.id,
      row.userId,
      row.refreshTokenHash,
      row.userAgent,
      row.ip,
      row.expiresAt,
      row.revokedAt,
      row.lastSeenAt,
      row.createdAt,
    );
  }

  assertUsable(now: Date): void {
    if (this.isRevoked || this._expiresAt <= now) {
      throw new AuthenticationError('UNAUTHENTICATED', 'Session is no longer valid');
    }
  }

  rotateRefresh(now: Date, ttlSeconds: number): string {
    this.assertUsable(now);
    const refreshToken = randomToken();
    this._refreshTokenHash = hashToken(refreshToken);
    this._lastSeenAt = now;
    this._expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    return refreshToken;
  }

  revoke(now: Date): void {
    if (this.isRevoked) {
      return;
    }

    this._revokedAt = now;
    this._lastSeenAt = now;
  }

  touch(now: Date): void {
    this.assertUsable(now);
    this._lastSeenAt = now;
  }
}
