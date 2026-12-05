import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import { DomainError } from '../errors/domain-error.js';
import { generateOtpDigits, hashOtp, otpEquals } from '../security/otp.js';
import type { AuthOtpPurpose } from '../types/nav.js';

const MAX_ATTEMPTS = 5;

export class AuthOtp {
  private constructor(
    readonly id: string,
    readonly userId: string,
    readonly purpose: AuthOtpPurpose,
    private _codeHash: string,
    readonly expiresAt: Date,
    private _consumedAt: Date | null,
    private _attemptCount: number,
    readonly createdAt: Date,
  ) {}

  get codeHash(): string {
    return this._codeHash;
  }

  get consumedAt(): Date | null {
    return this._consumedAt;
  }

  get attemptCount(): number {
    return this._attemptCount;
  }

  get isConsumed(): boolean {
    return this._consumedAt !== null;
  }

  static issue(
    input: {
      userId: string;
      purpose: AuthOtpPurpose;
      ttlSeconds: number;
      pepper: string;
    },
    clock: Clock,
  ): { otp: AuthOtp; code: string } {
    const now = clock.now();
    const code = generateOtpDigits(6);
    const otp = new AuthOtp(
      randomUUID(),
      input.userId,
      input.purpose,
      hashOtp(code, input.pepper),
      new Date(now.getTime() + input.ttlSeconds * 1000),
      null,
      0,
      now,
    );

    return { otp, code };
  }

  static rehydrate(row: {
    id: string;
    userId: string;
    purpose: AuthOtpPurpose;
    codeHash: string;
    expiresAt: Date;
    consumedAt: Date | null;
    attemptCount: number;
    createdAt: Date;
  }): AuthOtp {
    return new AuthOtp(
      row.id,
      row.userId,
      row.purpose,
      row.codeHash,
      row.expiresAt,
      row.consumedAt,
      row.attemptCount,
      row.createdAt,
    );
  }

  assertMatch(code: string, pepper: string, now: Date): void {
    if (this.isConsumed) {
      throw new AuthenticationError('INVALID_OTP', 'This code is no longer valid');
    }

    if (this.expiresAt <= now) {
      throw new AuthenticationError('INVALID_OTP', 'This code has expired');
    }

    if (this._attemptCount >= MAX_ATTEMPTS) {
      throw new AuthenticationError('INVALID_OTP', 'Too many incorrect attempts');
    }

    const incoming = hashOtp(code.trim(), pepper);

    if (!otpEquals(this._codeHash, incoming)) {
      this._attemptCount += 1;

      if (this._attemptCount >= MAX_ATTEMPTS) {
        this._consumedAt = now;
      }

      throw new AuthenticationError('INVALID_OTP', 'Invalid or expired code');
    }
  }

  consume(now: Date): void {
    if (this.isConsumed) {
      throw new DomainError('OTP_CONSUMED', 'This code was already used');
    }

    this._consumedAt = now;
  }

  isResendBlocked(now: Date, cooldownSeconds: number): boolean {
    return now.getTime() - this.createdAt.getTime() < cooldownSeconds * 1000;
  }
}
