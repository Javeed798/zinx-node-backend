import { randomUUID } from 'node:crypto';

import {
  OPTION_NAV_SLUG,
  type OptionKind,
} from '../catalog/option-catalog.js';
import {
  lifecycleAppliesToKind,
  type OptionLifecycleStatus,
} from '../catalog/option-lifecycle.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import {
  OptionRepository,
  type OptionListFilters,
  type OptionRow,
} from '../repositories/option.repository.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { Actor } from '../types/actor.js';

export class OptionService {
  private readonly options = new OptionRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly permissions: PermissionService,
  ) {}

  async list(actor: Actor, kind: OptionKind, page: PageQuery, filters: OptionListFilters = {}) {
    const organizationId = this.organizationId(actor);
    return this.sql.read(async (tx) => {
      const found = await this.options.list(tx, organizationId, kind, page, filters);
      return pageOf(found.items, found.total, page);
    });
  }

  async create(
    actor: Actor,
    input: {
      kind: OptionKind;
      name: string;
      symbol?: string;
      color?: string;
      lifecycleStatus?: OptionLifecycleStatus;
    },
  ): Promise<OptionRow> {
    await this.assertLevel(actor, input.kind, AccessLevel.WRITE);
    const organizationId = this.organizationId(actor);
    const code = slugify(input.name);
    const lifecycleStatus =
      lifecycleAppliesToKind(input.kind) ? (input.lifecycleStatus ?? 'active') : 'active';
    return this.sql.run(async (tx) => {
      if (await this.options.codeTaken(tx, organizationId, input.kind, code)) {
        throw new ConflictError('OPTION_EXISTS', 'That name is already used');
      }
      const id = randomUUID();
      await this.options.insert(tx, {
        id,
        organizationId,
        kind: input.kind,
        name: input.name,
        code,
        symbol: input.kind === 'currency' ? (input.symbol ?? null) : null,
        color: input.color ?? null,
        lifecycleStatus,
      });
      const created = await this.options.findById(tx, id);
      if (created === null) {
        throw new NotFoundError('Option', id);
      }
      return created;
    });
  }

  async rename(
    actor: Actor,
    id: string,
    input: { name?: string; color?: string | null; lifecycleStatus?: OptionLifecycleStatus },
  ): Promise<OptionRow> {
    const organizationId = this.organizationId(actor);
    return this.sql.run(async (tx) => {
      const current = await this.options.findById(tx, id);
      if (
        current === null ||
        (current.organizationId !== null && current.organizationId !== organizationId)
      ) {
        throw new NotFoundError('Option', id);
      }
      await this.assertLevel(actor, current.kind, AccessLevel.UPDATE);
      if (input.name !== undefined) {
        if (current.isLocked || current.organizationId === null) {
          throw new ConflictError('OPTION_LOCKED', 'Default values cannot be changed');
        }
        const renamed = await this.options.rename(tx, id, organizationId, input.name);
        if (!renamed) {
          throw new ConflictError('OPTION_LOCKED', 'Default values cannot be changed');
        }
      }
      if (input.color !== undefined) {
        const painted = await this.options.paint(tx, id, input.color);
        if (!painted) {
          throw new NotFoundError('Option', id);
        }
      }
      if (input.lifecycleStatus !== undefined) {
        if (!lifecycleAppliesToKind(current.kind)) {
          throw new ConflictError('OPTION_LOCKED', 'Status applies only to departments and designations');
        }
        if (current.isLocked || current.organizationId === null) {
          throw new ConflictError('OPTION_LOCKED', 'Built-in values cannot change status');
        }
        const updated = await this.options.setLifecycleStatus(
          tx,
          id,
          organizationId,
          input.lifecycleStatus,
        );
        if (!updated) {
          throw new ConflictError('OPTION_LOCKED', 'Could not update status');
        }
      }
      const next = await this.options.findById(tx, id);
      if (next === null) {
        throw new NotFoundError('Option', id);
      }
      return next;
    });
  }

  async remove(actor: Actor, id: string): Promise<void> {
    const organizationId = this.organizationId(actor);
    await this.sql.run(async (tx) => {
      const current = await this.requireOwn(tx, id, organizationId);
      await this.assertLevel(actor, current.kind, AccessLevel.DELETE);
      if (current.isLocked || current.organizationId === null) {
        throw new ConflictError('OPTION_LOCKED', 'Default values cannot be deleted');
      }
      if (await this.options.inUse(tx, id)) {
        throw new ConflictError(
          'OPTION_IN_USE',
          'Still assigned to employees, jobs, or projects — set status to Inactive instead',
        );
      }
      const removed = await this.options.softDelete(tx, id, organizationId);
      if (!removed) {
        throw new ConflictError('OPTION_LOCKED', 'Default values cannot be deleted');
      }
    });
  }

  async requireOption(
    sql: SqlExecutor,
    actor: Actor,
    id: string,
    kind: OptionKind,
  ): Promise<OptionRow> {
    const requireActive = lifecycleAppliesToKind(kind);
    const row = await this.options.findUsable(
      sql,
      id,
      this.organizationId(actor),
      kind,
      requireActive,
    );
    if (row === null) {
      throw new NotFoundError('Option', id);
    }
    return row;
  }

  async defaultId(sql: SqlExecutor, kind: OptionKind, code: string): Promise<string> {
    const row = await this.options.findSystemByCode(sql, kind, code);
    if (row === null) {
      throw new NotFoundError('Option');
    }
    return row.id;
  }

  private async requireOwn(
    sql: SqlExecutor,
    id: string,
    organizationId: string,
  ): Promise<OptionRow> {
    const current = await this.options.findById(sql, id);
    if (current === null || (current.organizationId !== null && current.organizationId !== organizationId)) {
      throw new NotFoundError('Option', id);
    }
    if (current.organizationId === null || current.isLocked) {
      throw new ConflictError('OPTION_LOCKED', 'Default values cannot be changed');
    }
    return current;
  }

  private async assertLevel(actor: Actor, kind: OptionKind, minimum: number): Promise<void> {
    const level = await this.permissions.levelFor(
      {
        userId: actor.userId,
        isSuper: actor.isSuper,
        isOrgAdmin: actor.isOrgAdmin,
      },
      OPTION_NAV_SLUG[kind],
    );
    if (level < minimum) {
      throw new AuthorizationError('FORBIDDEN', 'You do not have permission');
    }
  }

  private organizationId(actor: Actor): string {
    if (actor.organizationId === null) {
      throw new AuthorizationError('FORBIDDEN', 'An organization is required');
    }
    return actor.organizationId;
  }
}

function slugify(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base.length > 0 ? base : 'value';
}
