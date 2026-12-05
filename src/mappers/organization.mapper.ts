import { Organization } from '../entities/organization.js';
import { OrganizationRecord } from '../persistence/organization.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class OrganizationMapper implements Mapper<Organization, OrganizationRecord> {
  toDomain(row: OrganizationRecord): Organization {
    return Organization.rehydrate(
      {
        id: row.id,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        version: row.version,
      },
      {
        name: row.name,
        type: row.type,
        memberCount: row.memberCount,
        ownerUserId: row.ownerUserId,
        timezone: row.timezone,
      },
    );
  }

  toRow(entity: Organization): OrganizationRecord {
    const row = new OrganizationRecord();
    row.id = entity.id;
    row.name = entity.name;
    row.type = entity.type;
    row.memberCount = entity.memberCount;
    row.ownerUserId = entity.ownerUserId;
    row.timezone = entity.timezone;
    row.version = entity.version;
    row.createdAt = entity.createdAt;
    row.updatedAt = entity.updatedAt;
    row.deletedAt = entity.deletedAt;
    return row;
  }
}
