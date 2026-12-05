import { AuthOtp } from '../entities/auth-otp.js';
import { AuthOtpRecord } from '../persistence/auth-otp.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class AuthOtpMapper implements Mapper<AuthOtp, AuthOtpRecord> {
  toDomain(row: AuthOtpRecord): AuthOtp {
    return AuthOtp.rehydrate({
      id: row.id,
      userId: row.userId,
      purpose: row.purpose,
      codeHash: row.codeHash,
      expiresAt: row.expiresAt,
      consumedAt: row.consumedAt,
      attemptCount: row.attemptCount,
      createdAt: row.createdAt,
    });
  }

  toRow(entity: AuthOtp): AuthOtpRecord {
    const row = new AuthOtpRecord();
    row.id = entity.id;
    row.userId = entity.userId;
    row.purpose = entity.purpose;
    row.codeHash = entity.codeHash;
    row.expiresAt = entity.expiresAt;
    row.consumedAt = entity.consumedAt;
    row.attemptCount = entity.attemptCount;
    row.createdAt = entity.createdAt;
    return row;
  }
}
