import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, SUPPLY_SLUGS } from '../common.js';
import type { SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;

/** Entities that accept attachments: permission slug and owning table (all workspace-scoped). */
const ENTITIES: Record<string, { slug: string; table: string }> = {
  item: { slug: S.items, table: 'scm_items' },
  asset: { slug: S.assets, table: 'peo_assets' },
  incident: { slug: S.assets, table: 'scm_asset_incidents' },
  vendor: { slug: S.vendors, table: 'scm_vendors' },
  vendor_document: { slug: S.vendors, table: 'scm_vendor_documents' },
  contract: { slug: S.contracts, table: 'scm_contracts' },
  invoice: { slug: S.invoices, table: 'scm_vendor_invoices' },
  purchase_order: { slug: S.purchaseOrders, table: 'scm_purchase_orders' },
  goods_receipt: { slug: S.receiving, table: 'scm_goods_receipts' },
  inspection: { slug: S.receiving, table: 'scm_inspections' },
  purchase_return: { slug: S.returns, table: 'scm_purchase_returns' },
  requisition: { slug: S.requisitions, table: 'scm_requisitions' },
  rfq: { slug: S.rfqs, table: 'scm_rfqs' },
  quotation: { slug: S.rfqs, table: 'scm_quotations' },
  maintenance: { slug: S.maintenance, table: 'scm_maintenance_orders' },
  adjustment: { slug: S.adjustments, table: 'scm_stock_adjustments' },
  license: { slug: S.licenses, table: 'scm_software_licenses' },
};

export const ATTACHMENT_ENTITIES = Object.keys(ENTITIES) as [string, ...string[]];
export const attachmentKind = z
  .enum(['document', 'photo', 'specification', 'delivery_note', 'invoice', 'quotation', 'contract', 'certificate', 'acknowledgement', 'other'])
  .default('document');

export type AttachmentRow = { id: string; entity: string; entityId: string; kind: string; fileName: string; mimeType: string; sizeBytes: number; createdAt: string; uploadedByName: string | null };

export class AttachmentService {
  constructor(private readonly ctx: SupplyContext) {}

  private def(entity: string) {
    const d = ENTITIES[entity];
    if (!d) throw new ValidationError({ entity: 'Attachments are not supported here' });
    return d;
  }

  private async assertEntity(tx: SqlExecutor, workspaceId: string, entity: string, entityId: string) {
    const { table } = this.def(entity);
    const rows = await tx.query(`SELECT 1 AS x FROM ${table} WHERE id = $1 AND workspace_id = $2`, [entityId, workspaceId]);
    if (rows.length === 0) throw new NotFoundError(entity.replace(/_/g, ' '), entityId);
  }

  async list(actor: Actor, workspaceId: string, entity: string, entityId: string): Promise<AttachmentRow[]> {
    return this.ctx.sql.read(async (tx) => {
      const { slug } = this.def(entity);
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, slug);
      this.ctx.access.require(scope, slug, AccessLevel.READ);
      return this.listTx(tx, workspaceId, entity, entityId);
    });
  }

  listTx(tx: SqlExecutor, workspaceId: string, entity: string, entityId: string): Promise<AttachmentRow[]> {
    return tx.query<AttachmentRow>(
      `SELECT a.id, a.entity, a.entity_id AS "entityId", a.kind, a.file_name AS "fileName", a.mime_type AS "mimeType", a.size_bytes::int AS "sizeBytes",
              a.created_at::text AS "createdAt", CASE WHEN a.uploaded_by_kind = 'vendor' THEN 'Vendor' ELSE trim(concat_ws(' ', u.first_name, u.last_name)) END AS "uploadedByName"
         FROM scm_attachments a LEFT JOIN core_users u ON u.id = a.uploaded_by
        WHERE a.workspace_id = $1 AND a.entity = $2 AND a.entity_id = $3 AND a.deleted_at IS NULL ORDER BY a.created_at DESC`,
      [workspaceId, entity, entityId],
    );
  }

  async upload(actor: Actor, workspaceId: string, entity: string, entityId: string, kind: string, file: Express.Multer.File | undefined) {
    const { slug } = this.def(entity);
    await this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, slug);
      this.ctx.access.require(scope, slug, AccessLevel.WRITE, 'You cannot add files here');
      await this.assertEntity(tx, workspaceId, entity, entityId);
    });
    const saved = await this.ctx.files.save(workspaceId, file);
    try {
      return await this.ctx.sql.run(async (tx) => {
        const org = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [workspaceId]);
        const id = await this.insertTx(tx, workspaceId, entity, entityId, kind, saved, actor.userId, 'user');
        await audit(tx, { organizationId: org[0]!.organizationId, workspaceId, actor: { type: 'user', id: actor.userId }, entity, entityId, action: 'attachment_added', data: { attachmentId: id, fileName: saved.fileName } });
        return { id, fileName: saved.fileName, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes };
      });
    } catch (error) {
      await this.ctx.files.remove(saved.storageKey).catch(() => undefined);
      throw error;
    }
  }

  /** Stores the row once the file is in object storage. Used by internal uploads and the vendor portal. */
  async insertTx(tx: SqlExecutor, workspaceId: string, entity: string, entityId: string, kind: string, saved: { storageKey: string; fileName: string; mimeType: string; sizeBytes: number }, uploadedBy: string | null, by: 'user' | 'vendor') {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO scm_attachments (id, workspace_id, entity, entity_id, kind, file_name, mime_type, size_bytes, storage_key, uploaded_by, uploaded_by_kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, workspaceId, entity, entityId, attachmentKind.parse(kind), saved.fileName, saved.mimeType, saved.sizeBytes, saved.storageKey, uploadedBy, by],
    );
    return id;
  }

  async download(actor: Actor, workspaceId: string, id: string) {
    const row = await this.ctx.sql.read(async (tx) => {
      const rows = await tx.query<{ entity: string; storageKey: string; mimeType: string; fileName: string }>(
        `SELECT entity, storage_key AS "storageKey", mime_type AS "mimeType", file_name AS "fileName" FROM scm_attachments WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [id, workspaceId],
      );
      const r = rows[0];
      if (!r) throw new NotFoundError('Attachment', id);
      const { slug } = this.def(r.entity);
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, slug);
      this.ctx.access.require(scope, slug, AccessLevel.READ);
      return r;
    });
    return this.openRow(row);
  }

  async openRow(row: { storageKey: string; mimeType: string; fileName: string }) {
    const file = await this.ctx.files.open(row.storageKey, row.mimeType);
    if (!file) throw new NotFoundError('File');
    return { ...file, fileName: row.fileName };
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const rows = await tx.query<{ entity: string; entityId: string; fileName: string }>(
        `SELECT entity, entity_id AS "entityId", file_name AS "fileName" FROM scm_attachments WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [id, workspaceId],
      );
      const r = rows[0];
      if (!r) throw new NotFoundError('Attachment', id);
      const { slug } = this.def(r.entity);
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, slug);
      this.ctx.access.require(scope, slug, AccessLevel.UPDATE, 'You cannot remove files here');
      // Soft delete: files referenced by financial / compliance records stay retrievable for audit.
      await tx.query(`UPDATE scm_attachments SET deleted_at = now() WHERE id = $1`, [id]);
      await audit(tx, { organizationId: scope.organizationId, workspaceId, actor: scope.auditActor, entity: r.entity, entityId: r.entityId, action: 'attachment_removed', data: { attachmentId: id, fileName: r.fileName } });
    });
  }
}
