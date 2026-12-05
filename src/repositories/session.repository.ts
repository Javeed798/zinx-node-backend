import type { EntityManager } from 'typeorm';
import { IsNull } from 'typeorm';

import type { Database } from '../database/database.js';
import { Session } from '../entities/session.js';
import type { SessionMapper } from '../mappers/session.mapper.js';
import { SessionRecord } from '../persistence/session.record.js';

export class SessionRepository {
  constructor(
    private readonly database: Database,
    private readonly mapper: SessionMapper,
  ) {}

  private manager(executor?: EntityManager): EntityManager {
    return executor ?? this.database.manager;
  }

  async findById(id: string, executor?: EntityManager): Promise<Session | null> {
    const row = await this.manager(executor).findOne(SessionRecord, {
      where: { id },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async findByRefreshHash(
    refreshTokenHash: string,
    executor?: EntityManager,
  ): Promise<Session | null> {
    const row = await this.manager(executor).findOne(SessionRecord, {
      where: { refreshTokenHash },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async listByUser(userId: string, executor?: EntityManager): Promise<Session[]> {
    const rows = await this.manager(executor).find(SessionRecord, {
      where: { userId, revokedAt: IsNull() },
      order: { createdAt: 'DESC' },
    });

    return rows.map((row) => this.mapper.toDomain(row));
  }

  async save(entity: Session, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(SessionRecord, {
      where: { id: entity.id },
    });

    if (existing === null) {
      await manager.insert(SessionRecord, row);
      return;
    }

    await manager.update(SessionRecord, { id: entity.id }, row);
  }

  async revokeAllForUser(
    userId: string,
    now: Date,
    executor?: EntityManager,
  ): Promise<void> {
    await this.manager(executor)
      .createQueryBuilder()
      .update(SessionRecord)
      .set({ revokedAt: now, lastSeenAt: now })
      .where('user_id = :userId', { userId })
      .andWhere('revoked_at IS NULL')
      .execute();
  }
}
