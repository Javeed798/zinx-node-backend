import { Role } from '../entities/role.js';
import { RoleRecord } from '../persistence/role.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class RoleMapper implements Mapper<Role, RoleRecord> {
  toDomain(row: RoleRecord): Role {
    return Role.rehydrate(
      {
        id: row.id,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        version: row.version,
      },
      {
        slug: row.slug,
        name: row.name,
        description: row.description,
        isSystem: row.isSystem,
        organizationId: row.organizationId,
      },
    );
  }

  toRow(entity: Role): RoleRecord {
    const row = new RoleRecord();
    row.id = entity.id;
    row.slug = entity.slug;
    row.name = entity.name;
    row.description = entity.description;
    row.isSystem = entity.isSystem;
    row.organizationId = entity.organizationId;
    row.version = entity.version;
    row.createdAt = entity.createdAt;
    row.updatedAt = entity.updatedAt;
    row.deletedAt = entity.deletedAt;
    return row;
  }
}
