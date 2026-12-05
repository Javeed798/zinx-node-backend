import { NavNode } from '../entities/nav-node.js';
import { NavNodeRecord } from '../persistence/nav-node.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class NavNodeMapper implements Mapper<NavNode, NavNodeRecord> {
  toDomain(row: NavNodeRecord): NavNode {
    return NavNode.rehydrate(
      {
        id: row.id,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        version: row.version,
      },
      {
        parentId: row.parentId,
        type: row.type,
        slug: row.slug,
        name: row.name,
        icon: row.icon,
        href: row.href,
        position: row.position,
        isActive: row.isActive,
      },
    );
  }

  toRow(entity: NavNode): NavNodeRecord {
    const row = new NavNodeRecord();
    row.id = entity.id;
    row.parentId = entity.parentId;
    row.type = entity.type;
    row.slug = entity.slug;
    row.name = entity.name;
    row.icon = entity.icon;
    row.href = entity.href;
    row.position = entity.position;
    row.isActive = entity.isActive;
    row.version = entity.version;
    row.createdAt = entity.createdAt;
    row.updatedAt = entity.updatedAt;
    row.deletedAt = entity.deletedAt;
    return row;
  }
}
