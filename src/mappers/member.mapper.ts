import { Member } from '../entities/member.js';
import { MemberRecord } from '../persistence/member.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class MemberMapper implements Mapper<Member, MemberRecord> {
  toDomain(row: MemberRecord): Member {
    return Member.rehydrate(
      {
        id: row.id,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        version: row.version,
      },
      {
        workspaceId: row.workspaceId,
        userId: row.userId,
        role: row.role,
        seatType: row.seatType,
      },
    );
  }

  toRow(entity: Member): MemberRecord {
    const row = new MemberRecord();
    row.id = entity.id;
    row.workspaceId = entity.workspaceId;
    row.userId = entity.userId;
    row.role = entity.role;
    row.seatType = entity.seatType;
    row.version = entity.version;
    row.createdAt = entity.createdAt;
    row.updatedAt = entity.updatedAt;
    row.deletedAt = entity.deletedAt;
    return row;
  }
}
