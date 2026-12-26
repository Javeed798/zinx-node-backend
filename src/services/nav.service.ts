import type { RoleSeeder } from '../catalog/role-seeder.js';
import type { Clock } from '../common/clock.js';
import { NavNode } from '../entities/nav-node.js';
import { ConflictError } from '../errors/conflict-error.js';
import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { NavNodeRepository } from '../repositories/nav-node.repository.js';
import type { Actor } from '../types/actor.js';
import type { NavNodeType } from '../types/nav.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import { UNGATED_SIDEBAR_SLUGS, productKeyForSidebar } from '../catalog/product-modules.js';
import { featureForNavSlug, lockedFeature } from '../billing/plan-features.js';

export interface NavTreeItem {
  readonly node: NavNode;
  readonly children: NavTreeItem[];
}

export interface VisibleNavItem {
  readonly node: NavNode;
  readonly effectiveLevel: number;
  readonly children: VisibleNavItem[];
}

export class NavService {
  constructor(
    private readonly clock: Clock,
    private readonly navNodes: NavNodeRepository,
    private readonly permissions: PermissionService,
    private readonly roleSeeder: RoleSeeder,
    private readonly entitlements: EntitlementService | null = null,
  ) {}

  async listTree(_actor: Actor, includeDeleted = false): Promise<NavTreeItem[]> {
    const nodes = await this.navNodes.list(includeDeleted);
    return this.buildTree(nodes);
  }

  async getById(_actor: Actor, id: string): Promise<NavNode> {
    return this.requireNode(id);
  }

  async create(
    _actor: Actor,
    input: {
      type: NavNodeType;
      parentId?: string | null;
      slug: string;
      name: string;
      icon?: string | null;
      href?: string | null;
      position?: number;
    },
  ): Promise<NavNode> {
    const parent =
      input.parentId === undefined || input.parentId === null
        ? null
        : await this.requireNode(input.parentId);

    const created = NavNode.create(
      {
        parent,
        type: input.type,
        slug: input.slug,
        name: input.name,
        icon: input.icon,
        href: input.href,
        position: input.position,
      },
      this.clock,
    );
    await this.navNodes.save(created);
    await this.roleSeeder.grantNodeToOrgAdmins(created.id);
    await this.permissions.invalidate();
    return created;
  }

  async update(
    _actor: Actor,
    id: string,
    input: {
      name?: string;
      icon?: string | null;
      href?: string | null;
      position?: number;
      isActive?: boolean;
    },
    expectedVersion?: number,
  ): Promise<NavNode> {
    const found = await this.requireNode(id, expectedVersion);
    const before = found.version;
    found.applyDetails(input, this.clock);

    if (found.version !== before) {
      await this.navNodes.save(found);
    }

    await this.permissions.invalidate();
    return found;
  }

  async archive(
    _actor: Actor,
    id: string,
    expectedVersion?: number,
  ): Promise<NavNode> {
    const found = await this.requireNode(id, expectedVersion);
    const children = await this.navNodes.countChildren(found.id);

    if (children > 0) {
      throw new DomainError(
        'HAS_CHILDREN',
        'Archive or move the child nodes first',
        { id: found.id, children },
      );
    }

    found.archive(this.clock);
    await this.navNodes.save(found);
    await this.permissions.invalidate();
    return found;
  }

  async restore(
    _actor: Actor,
    id: string,
    expectedVersion?: number,
  ): Promise<NavNode> {
    const found = await this.navNodes.findByIdIncludingDeleted(id);

    if (found === null) {
      throw new NotFoundError('NavNode', id);
    }

    this.assertVersion(found, expectedVersion);
    found.restore(this.clock);
    await this.navNodes.save(found);
    await this.permissions.invalidate();
    return found;
  }

  async reorder(
    _actor: Actor,
    items: { id: string; position: number }[],
  ): Promise<NavNode[]> {
    const result: NavNode[] = [];

    for (const item of items) {
      const node = await this.requireNode(item.id);
      const before = node.version;
      node.reorder(item.position, this.clock);

      if (node.version !== before) {
        await this.navNodes.save(node);
      }

      result.push(node);
    }

    await this.permissions.invalidate();
    return result;
  }

  async visibleTree(actor: Actor): Promise<VisibleNavItem[]> {
    const nodes = (await this.navNodes.list(false)).filter((node) => node.isActive);
    const elevated = actor.isSuper || actor.isOrgAdmin;
    const levels = elevated
      ? {}
      : await this.permissions.levelsForUser({
          userId: actor.userId,
          isSuper: false,
        });

    const levelOf = (node: NavNode): number =>
      elevated ? AccessLevel.ALL : levels[node.slug] ?? 0;

    const visible = this.buildVisible(this.buildTree(nodes), levelOf);
    if (!this.entitlements || !actor.organizationId || actor.isSuper) return visible;
    const snap = await this.entitlements.snapshot(actor.organizationId, actor);
    const licensed = new Set(snap.products);
    const keep = (item: VisibleNavItem): VisibleNavItem | null => {
      const children = item.children.map(keep).filter((child): child is VisibleNavItem => child !== null);
      if (item.node.type === 'sidebar') {
        if (!UNGATED_SIDEBAR_SLUGS.has(item.node.slug)) {
          const key = productKeyForSidebar(item.node.slug);
          if (!snap.access) return null;
          if (key && !licensed.has(key)) return null;
        }
      }
      if (lockedFeature(snap.planId, featureForNavSlug(item.node.slug))) return null;
      if ((item.node.type === 'subsidebar' || item.node.type === 'sidebar') && item.children.length > 0 && children.length === 0) {
        return null;
      }
      return { ...item, children };
    };
    return visible.map(keep).filter((item): item is VisibleNavItem => item !== null);
  }

  private buildTree(nodes: NavNode[]): NavTreeItem[] {
    const childrenByParent = new Map<string | null, NavNode[]>();

    for (const node of nodes) {
      const bucket = childrenByParent.get(node.parentId) ?? [];
      bucket.push(node);
      childrenByParent.set(node.parentId, bucket);
    }

    const build = (parentId: string | null): NavTreeItem[] =>
      (childrenByParent.get(parentId) ?? []).map((node) => ({
        node,
        children: build(node.id),
      }));

    return build(null);
  }

  private buildVisible(
    items: NavTreeItem[],
    levelOf: (node: NavNode) => number,
  ): VisibleNavItem[] {
    const result: VisibleNavItem[] = [];

    for (const item of items) {
      const children = this.buildVisible(item.children, levelOf);
      const effectiveLevel = levelOf(item.node);

      if (effectiveLevel >= AccessLevel.READ || children.length > 0) {
        result.push({ node: item.node, effectiveLevel, children });
      }
    }

    return result;
  }

  private async requireNode(
    id: string,
    expectedVersion?: number,
  ): Promise<NavNode> {
    const node = await this.navNodes.findById(id);

    if (node === null) {
      throw new NotFoundError('NavNode', id);
    }

    this.assertVersion(node, expectedVersion);
    return node;
  }

  private assertVersion(node: NavNode, expectedVersion?: number): void {
    if (expectedVersion !== undefined && node.version !== expectedVersion) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Navigation node was modified by someone else',
        { id: node.id, version: node.version },
      );
    }
  }
}
