import {
  PRODUCT_KEYS,
  type ProductKey,
} from '../catalog/product-modules.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { WorkspaceProductRepository } from '../repositories/workspace-product.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';

export class WorkspaceProductService {
  private readonly products = new WorkspaceProductRepository();
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly entitlements: EntitlementService | null = null,
  ) {}

  async list(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await this.products.list(tx, workspaceId);
      const licensed = this.entitlements ? await this.entitlements.productsForWorkspace(workspaceId) : rows.map((r) => r.productKey);
      const allowed = new Set(licensed);
      const items = rows.filter((row) => allowed.has(row.productKey));
      return {
        products: items.map((r) => r.productKey),
        items,
      };
    });
  }

  async isEnabled(workspaceId: string, productKey: ProductKey): Promise<boolean> {
    if (this.entitlements) {
      const licensed = await this.entitlements.isWorkspaceLicensed(workspaceId, productKey);
      if (!licensed) return false;
    }
    return this.sql.read(async (tx) => this.products.isEnabled(tx, workspaceId, productKey));
  }

  /** Internal: enabled product keys without RBAC (executor, schedulers). */
  async listProductKeys(workspaceId: string): Promise<ProductKey[]> {
    return this.sql.read(async (tx) => {
      const rows = await this.products.list(tx, workspaceId);
      if (!this.entitlements) return rows.map((r) => r.productKey);
      const licensed = new Set(await this.entitlements.productsForWorkspace(workspaceId));
      return rows.map((r) => r.productKey).filter((key) => licensed.has(key));
    });
  }

  async requireEnabled(workspaceId: string, productKey: ProductKey): Promise<void> {
    const ok = await this.isEnabled(workspaceId, productKey);
    if (!ok) {
      throw new AuthorizationError(
        'PRODUCT_DISABLED',
        `The ${productKey.toUpperCase()} module is not enabled for this workspace.`,
      );
    }
  }

  async replace(actor: Actor, workspaceId: string, productKeys: ProductKey[]) {
    if (!actor.isSuper) {
      throw new AuthorizationError('FORBIDDEN', 'Workspace products follow the organization plan and cannot be edited.');
    }
    const unique = [...new Set(productKeys)].filter((k) => PRODUCT_KEYS.includes(k));
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.products.replace(tx, workspaceId, unique);
    });
    return this.list(actor, workspaceId);
  }

  async seedNewWorkspace(workspaceId: string, _keys?: readonly ProductKey[]) {
    if (this.entitlements) {
      await this.entitlements.seedWorkspace(workspaceId);
      return;
    }
    await this.sql.run(async (tx) => {
      await this.products.enableDefaults(tx, workspaceId, PRODUCT_KEYS);
    });
  }

  async limitsFor(workspaceId: string, productKey: ProductKey): Promise<Record<string, unknown>> {
    return this.sql.read(async (tx) => this.products.limitsFor(tx, workspaceId, productKey));
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }
}
