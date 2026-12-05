import type { NavNode } from '../entities/nav-node.js';
import type { Role } from '../entities/role.js';
import type { RoleNavGrant } from '../entities/role-nav-grant.js';
import type { UserNavGrant } from '../entities/user-nav-grant.js';
import type { NavNodeType } from '../types/nav.js';
import type { NavTreeItem, VisibleNavItem } from '../services/nav.service.js';

export class RoleResponseDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly isSystem: boolean;
  readonly isPlatform: boolean;
  readonly organizationId: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;

  constructor(role: Role) {
    this.id = role.id;
    this.slug = role.slug;
    this.name = role.name;
    this.description = role.description;
    this.isSystem = role.isSystem;
    this.isPlatform = role.isPlatform;
    this.organizationId = role.organizationId;
    this.version = role.version;
    this.createdAt = role.createdAt.toISOString();
    this.updatedAt = role.updatedAt.toISOString();
    this.deletedAt = role.deletedAt?.toISOString() ?? null;
  }
}

export class NavNodeResponseDto {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: NavNodeType;
  readonly slug: string;
  readonly name: string;
  readonly icon: string | null;
  readonly href: string | null;
  readonly position: number;
  readonly isActive: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;

  constructor(node: NavNode) {
    this.id = node.id;
    this.parentId = node.parentId;
    this.type = node.type;
    this.slug = node.slug;
    this.name = node.name;
    this.icon = node.icon;
    this.href = node.href;
    this.position = node.position;
    this.isActive = node.isActive;
    this.version = node.version;
    this.createdAt = node.createdAt.toISOString();
    this.updatedAt = node.updatedAt.toISOString();
    this.deletedAt = node.deletedAt?.toISOString() ?? null;
  }
}

export class NavTreeItemDto {
  readonly node: NavNodeResponseDto;
  readonly children: NavTreeItemDto[];

  constructor(item: NavTreeItem) {
    this.node = new NavNodeResponseDto(item.node);
    this.children = item.children.map((child) => new NavTreeItemDto(child));
  }
}

export class VisibleNavItemDto {
  readonly id: string;
  readonly type: NavNodeType;
  readonly slug: string;
  readonly name: string;
  readonly icon: string | null;
  readonly href: string | null;
  readonly position: number;
  readonly effectiveLevel: number;
  readonly children: VisibleNavItemDto[];

  constructor(item: VisibleNavItem) {
    this.id = item.node.id;
    this.type = item.node.type;
    this.slug = item.node.slug;
    this.name = item.node.name;
    this.icon = item.node.icon;
    this.href = item.node.href;
    this.position = item.node.position;
    this.effectiveLevel = item.effectiveLevel;
    this.children = item.children.map((child) => new VisibleNavItemDto(child));
  }
}

export class RoleNavGrantResponseDto {
  readonly roleId: string;
  readonly navNodeId: string;
  readonly level: number;
  readonly grantedAt: string;

  constructor(grant: RoleNavGrant) {
    this.roleId = grant.roleId;
    this.navNodeId = grant.navNodeId;
    this.level = grant.level;
    this.grantedAt = grant.grantedAt.toISOString();
  }
}

export class UserNavGrantResponseDto {
  readonly userId: string;
  readonly navNodeId: string;
  readonly level: number;
  readonly grantedBy: string | null;
  readonly grantedAt: string;

  constructor(grant: UserNavGrant) {
    this.userId = grant.userId;
    this.navNodeId = grant.navNodeId;
    this.level = grant.level;
    this.grantedBy = grant.grantedBy;
    this.grantedAt = grant.grantedAt.toISOString();
  }
}
