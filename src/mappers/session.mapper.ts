import { Session } from '../entities/session.js';
import { SessionRecord } from '../persistence/session.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class SessionMapper implements Mapper<Session, SessionRecord> {
  toDomain(row: SessionRecord): Session {
    return Session.rehydrate({
      id: row.id,
      userId: row.userId,
      refreshTokenHash: row.refreshTokenHash,
      userAgent: row.userAgent,
      ip: row.ip,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      lastSeenAt: row.lastSeenAt,
      createdAt: row.createdAt,
    });
  }

  toRow(entity: Session): SessionRecord {
    const row = new SessionRecord();
    row.id = entity.id;
    row.userId = entity.userId;
    row.refreshTokenHash = entity.refreshTokenHash;
    row.userAgent = entity.userAgent;
    row.ip = entity.ip;
    row.expiresAt = entity.expiresAt;
    row.revokedAt = entity.revokedAt;
    row.lastSeenAt = entity.lastSeenAt;
    row.createdAt = entity.createdAt;
    return row;
  }
}
