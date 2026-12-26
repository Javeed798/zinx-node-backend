import type { EntityManager } from 'typeorm';

import type { Clock } from '../common/clock.js';
import { NavNode } from '../entities/nav-node.js';
import type { NavNodeRepository } from '../repositories/nav-node.repository.js';
import { CRM_RETIRED_SLUGS } from './crm-nav-catalog.js';
import { NAV_CATALOG, type NavCatalogNode } from './nav-catalog.js';

const RETIRED_SLUGS = [
  'work.my-work',
  'people.pay',
  'people.leave-group',
  'people.holiday-group',
  'people.compensation-group',
  'people.payroll-group',
  'people.benefits-group',
  'people.expenses-group',
  'people.assets',
  'people.engagement',
  'people.operations',
  'people.compliance',
  'people.analytics',
  ...CRM_RETIRED_SLUGS,
  'field',
  'appointments',
  'livechat',
  'marketing',
  'surveys',
  'contracts',
  'fleet',
  'rentals',
  'sign',
  'repairs',
  'events',
  'visitors',
  'blog',
  'memberships',
  'warranty',
  'documents',
  'learn',
  'gifts',
  'forum',
  'rooms',
  'lunch',
  'planning',
  'ideas',
  'plm',
  'social',
  'safety',
] as const;

export class NavSeeder {
  constructor(
    private readonly clock: Clock,
    private readonly navNodes: NavNodeRepository,
  ) {}

  async ensure(executor?: EntityManager): Promise<void> {
    await this.walk(NAV_CATALOG, null, executor);
    for (const slug of RETIRED_SLUGS) {
      const node = await this.navNodes.findBySlug(slug, executor);
      if (node === null || !node.isActive) continue;
      node.applyDetails({ isActive: false }, this.clock);
      await this.navNodes.save(node, executor);
    }
  }

  private async walk(
    nodes: readonly NavCatalogNode[],
    parent: NavNode | null,
    executor?: EntityManager,
  ): Promise<void> {
    for (const [index, node] of nodes.entries()) {
      let existing = await this.navNodes.findBySlug(node.slug, executor);

      if (existing === null) {
        existing = NavNode.create(
          {
            parent,
            type: node.type,
            slug: node.slug,
            name: node.name,
            icon: node.icon ?? null,
            href: node.href ?? null,
            position: index,
          },
          this.clock,
        );
        await this.navNodes.save(existing, executor);
      } else {
        const before = existing.version;
        existing.applyDetails(
          {
            name: node.name,
            icon: node.icon ?? null,
            href: node.href ?? null,
            position: index,
            isActive: true,
          },
          this.clock,
        );
        if (parent !== null && existing.parentId !== parent.id) {
          const stamp = existing.version === before ? this.clock : undefined;
          existing.relocate(parent, stamp);
        }
        if (existing.version !== before) {
          await this.navNodes.save(existing, executor);
        }
      }

      if (node.children !== undefined && node.children.length > 0) {
        await this.walk(node.children, existing, executor);
      }
    }
  }
}
