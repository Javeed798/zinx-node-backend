import type { EntityManager } from 'typeorm';

import type { Database } from '../database/database.js';
import { AuthOtp } from '../entities/auth-otp.js';
import type { AuthOtpMapper } from '../mappers/auth-otp.mapper.js';
import { AuthOtpRecord } from '../persistence/auth-otp.record.js';
import type { AuthOtpPurpose } from '../types/nav.js';

export class AuthOtpRepository {
  constructor(
    private readonly database: Database,
    private readonly mapper: AuthOtpMapper,
  ) {}

  private manager(executor?: EntityManager): EntityManager {
    return executor ?? this.database.manager;
  }

  async findLatest(
    userId: string,
    purpose: AuthOtpPurpose,
    executor?: EntityManager,
  ): Promise<AuthOtp | null> {
    const row = await this.manager(executor).findOne(AuthOtpRecord, {
      where: { userId, purpose },
      order: { createdAt: 'DESC' },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async save(entity: AuthOtp, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(AuthOtpRecord, {
      where: { id: entity.id },
    });

    if (existing === null) {
      await manager.insert(AuthOtpRecord, row);
      return;
    }

    await manager.update(AuthOtpRecord, { id: entity.id }, row);
  }
}
