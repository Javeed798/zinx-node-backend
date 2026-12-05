import { readPreferences, Workspace } from '../entities/workspace.js';
import { WorkspaceRecord } from '../persistence/workspace.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class WorkspaceMapper implements Mapper<Workspace, WorkspaceRecord> {
  toDomain(row: WorkspaceRecord): Workspace {
    return Workspace.rehydrate(
      {
        id: row.id,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        version: row.version,
      },
      {
        organizationId: row.organizationId,
        name: row.name,
        slug: row.slug,
        isDefault: row.isDefault,
        timezone: row.timezone,
        locale: row.locale,
        description: row.description,
        industry: row.industry,
        companySize: row.companySize,
        preferences: readPreferences(row.preferences),
      },
    );
  }

  toRow(entity: Workspace): WorkspaceRecord {
    const row = new WorkspaceRecord();
    row.id = entity.id;
    row.organizationId = entity.organizationId;
    row.name = entity.name;
    row.slug = entity.slug;
    row.isDefault = entity.isDefault;
    row.timezone = entity.timezone;
    row.locale = entity.locale;
    row.description = entity.description;
    row.industry = entity.industry;
    row.companySize = entity.companySize;
    row.preferences = entity.preferences;
    row.version = entity.version;
    row.createdAt = entity.createdAt;
    row.updatedAt = entity.updatedAt;
    row.deletedAt = entity.deletedAt;
    return row;
  }
}
