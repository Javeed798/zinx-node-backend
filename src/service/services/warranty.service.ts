import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { contains, nextNumber, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type ServiceAccess, SVC_PREFIXES, SVC_SLUGS as S, svcAudit } from '../common.js';
import type { FieldService } from './field.service.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const uuid = z.string().uuid().nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();

export const warrantyBody = z.object({
  serial: z.string().trim().min(2).max(120),
  productName: z.string().trim().min(2).max(200),
  companyId: uuid,
  assetId: uuid,
  contractId: uuid,
  customerEmail: z.string().trim().email().max(200).nullable().optional(),
  startsOn: isoDate,
  endsOn: isoDate,
  notes: text(2000),
});
export const warrantyPatch = warrantyBody.partial().extend({ status: z.enum(['active', 'expired', 'void']).optional() });
export const warrantyListQuery = z.object({
  status: z.enum(['active', 'expired', 'void']).optional(),
  companyId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
});
export const claimBody = z.object({
  description: z.string().trim().min(3).max(4000),
  ticketId: uuid,
  raiseWorkOrder: z.boolean().default(false),
});
export const claimDecideBody = z.object({
  status: z.enum(['approved', 'rejected', 'closed']),
  resolution: text(4000),
});
export const contractBody = z.object({
  name: z.string().trim().min(2).max(200),
  companyId: uuid,
  startsOn: isoDate,
  endsOn: isoDate,
  visitsIncluded: z.coerce.number().int().min(0).max(10_000).default(0),
  notes: text(2000),
  status: z.enum(['draft', 'active', 'expired', 'cancelled']).default('active'),
});
export const contractPatch = contractBody.partial();

const STATUS_SQL = `CASE
  WHEN r.status = 'void' THEN 'void'
  WHEN r.ends_on IS NOT NULL AND r.ends_on < CURRENT_DATE THEN 'expired'
  ELSE r.status END`;

export class WarrantyService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
    private readonly field: FieldService,
  ) {}

  async records(actor: Actor, workspaceId: string, query: z.infer<typeof warrantyListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.READ);
      const p = new Params([workspaceId]);
      const where = ['r.workspace_id = $1', 'r.deleted_at IS NULL'];
      if (query.status) where.push(`${STATUS_SQL} = ${p.add(query.status)}`);
      if (query.companyId) where.push(`r.company_id = ${p.add(query.companyId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(r.number ILIKE ${t} OR r.serial ILIKE ${t} OR r.product_name ILIKE ${t} OR coalesce(c.name,'') ILIKE ${t})`);
      }
      return tx.query(
        `SELECT r.id, r.number, r.serial, r.product_name AS "productName", r.company_id AS "companyId", c.name AS "customerName",
                r.asset_id AS "assetId", a.asset_tag AS "assetTag", r.contract_id AS "contractId", r.customer_email AS "customerEmail",
                r.starts_on::text AS "startsOn", r.ends_on::text AS "endsOn", ${STATUS_SQL} AS status, r.notes,
                (SELECT count(*) FROM wty_claims k WHERE k.record_id = r.id AND k.status = 'open')::int AS "openClaims",
                r.created_at AS "createdAt"
           FROM wty_records r
           LEFT JOIN crm_companies c ON c.id = r.company_id
           LEFT JOIN peo_assets a ON a.id = r.asset_id
          WHERE ${where.join(' AND ')}
          ORDER BY r.created_at DESC`,
        p.values,
      );
    });
  }

  async record(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.READ);
      const rows = await tx.query(
        `SELECT r.id, r.number, r.serial, r.product_name AS "productName", r.company_id AS "companyId", c.name AS "customerName",
                r.asset_id AS "assetId", a.asset_tag AS "assetTag", r.contract_id AS "contractId", w.number AS "contractNumber",
                r.customer_email AS "customerEmail", r.starts_on::text AS "startsOn", r.ends_on::text AS "endsOn",
                ${STATUS_SQL} AS status, r.notes, r.created_at AS "createdAt"
           FROM wty_records r
           LEFT JOIN crm_companies c ON c.id = r.company_id
           LEFT JOIN peo_assets a ON a.id = r.asset_id
           LEFT JOIN wty_contracts w ON w.id = r.contract_id
          WHERE r.id = $1 AND r.workspace_id = $2 AND r.deleted_at IS NULL`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Warranty', id);
      const claims = await tx.query(
        `SELECT k.id, k.number, k.description, k.status, k.ticket_id AS "ticketId", k.work_order_id AS "workOrderId",
                o.number AS "workOrderNumber", k.resolution, k.created_at AS "createdAt"
           FROM wty_claims k LEFT JOIN fsm_work_orders o ON o.id = k.work_order_id
          WHERE k.record_id = $1 ORDER BY k.created_at DESC`,
        [id],
      );
      return { ...rows[0], claims };
    });
  }

  async createRecord(actor: Actor, workspaceId: string, input: z.infer<typeof warrantyBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.WRITE);
      if (input.companyId) {
        const rows = await tx.query(`SELECT 1 FROM crm_companies WHERE id = $1 AND workspace_id = $2`, [input.companyId, workspaceId]);
        if (!rows.length) throw new ValidationError({ companyId: 'Unknown customer' });
      }
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'wty_record', SVC_PREFIXES);
      try {
        await tx.query(
          `INSERT INTO wty_records (id, organization_id, workspace_id, number, serial, product_name, company_id, asset_id, contract_id, customer_email, starts_on, ends_on, notes, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [id, scope.organizationId, workspaceId, number, input.serial, input.productName, input.companyId ?? null, input.assetId ?? null,
            input.contractId ?? null, input.customerEmail ?? null, input.startsOn ?? null, input.endsOn ?? null, input.notes ?? null, actor.userId],
        );
      } catch (error) {
        if (error instanceof Error && /wty_records_serial_idx/.test(error.message)) throw new ConflictError('WARRANTY_SERIAL', 'That serial already has a warranty');
        throw error;
      }
      await svcAudit(tx, scope, 'wty_record', id, 'created', input, number);
      return { id, number };
    });
  }

  async updateRecord(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof warrantyPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.UPDATE);
      const rows = await tx.query(
        `UPDATE wty_records SET
           serial = coalesce($3, serial), product_name = coalesce($4, product_name), company_id = coalesce($5, company_id),
           asset_id = coalesce($6, asset_id), contract_id = coalesce($7, contract_id), customer_email = coalesce($8, customer_email),
           starts_on = coalesce($9, starts_on), ends_on = coalesce($10, ends_on), notes = coalesce($11, notes),
           status = coalesce($12, status), updated_at = now()
         WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING number`,
        [id, workspaceId, input.serial ?? null, input.productName ?? null, input.companyId ?? null, input.assetId ?? null, input.contractId ?? null,
          input.customerEmail ?? null, input.startsOn ?? null, input.endsOn ?? null, input.notes ?? null, input.status ?? null],
      );
      if (!rows[0]) throw new NotFoundError('Warranty', id);
      await svcAudit(tx, scope, 'wty_record', id, 'updated', input, (rows[0] as { number: string }).number);
      return this.record(actor, workspaceId, id);
    });
  }

  async fileClaim(actor: Actor, workspaceId: string, recordId: string, input: z.infer<typeof claimBody>) {
    const created = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.WRITE);
      const records = await tx.query<{ id: string; number: string; status: string; endsOn: string | null; companyId: string | null; productName: string }>(
        `SELECT id, number, status, ends_on::text AS "endsOn", company_id AS "companyId", product_name AS "productName"
           FROM wty_records WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [recordId, workspaceId],
      );
      const rec = records[0];
      if (!rec) throw new NotFoundError('Warranty', recordId);
      if (rec.status === 'void' || (rec.endsOn && rec.endsOn < new Date().toISOString().slice(0, 10))) {
        throw new ConflictError('WARRANTY_INACTIVE', `${rec.number} is no longer active`);
      }
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'wty_claim', SVC_PREFIXES);
      await tx.query(
        `INSERT INTO wty_claims (id, record_id, workspace_id, number, description, ticket_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, recordId, workspaceId, number, input.description, input.ticketId ?? null, actor.userId],
      );
      await svcAudit(tx, scope, 'wty_claim', id, 'filed', input, number);
      return { id, number, companyId: rec.companyId, productName: rec.productName };
    });
    if (!input.raiseWorkOrder) return { id: created.id, number: created.number };
    const wo = await this.field.create(actor, workspaceId, {
      subject: `Warranty ${created.number}: ${created.productName}`,
      description: input.description,
      priority: 'high',
      companyId: created.companyId,
      ticketId: input.ticketId,
      warrantyClaimId: created.id,
    });
    await this.sql.run(async (tx) => {
      await tx.query(`UPDATE wty_claims SET work_order_id = $2, updated_at = now() WHERE id = $1`, [created.id, wo.id]);
    });
    return { id: created.id, number: created.number, workOrderId: wo.id, workOrderNumber: wo.number };
  }

  async decideClaim(actor: Actor, workspaceId: string, claimId: string, input: z.infer<typeof claimDecideBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.UPDATE);
      const rows = await tx.query<{ id: string; number: string; status: string; recordId: string }>(
        `UPDATE wty_claims SET status = $3, resolution = coalesce($4, resolution), updated_at = now()
          WHERE id = $1 AND workspace_id = $2 AND status = 'open' RETURNING id, number, status, record_id AS "recordId"`,
        [claimId, workspaceId, input.status, input.resolution ?? null],
      );
      if (!rows[0]) throw new ConflictError('CLAIM_STATE', 'Only an open claim can be decided');
      await svcAudit(tx, scope, 'wty_claim', claimId, input.status, input, rows[0].number);
      return { id: claimId, status: input.status, recordId: rows[0].recordId };
    });
  }

  async contracts(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.READ);
      return tx.query(
        `SELECT k.id, k.number, k.name, k.company_id AS "companyId", c.name AS "customerName",
                k.starts_on::text AS "startsOn", k.ends_on::text AS "endsOn",
                k.visits_included AS "visitsIncluded", k.visits_used AS "visitsUsed",
                CASE WHEN k.status = 'cancelled' THEN 'cancelled'
                     WHEN k.ends_on IS NOT NULL AND k.ends_on < CURRENT_DATE THEN 'expired'
                     ELSE k.status END AS status,
                k.notes, k.created_at AS "createdAt"
           FROM wty_contracts k LEFT JOIN crm_companies c ON c.id = k.company_id
          WHERE k.workspace_id = $1 AND k.deleted_at IS NULL
          ORDER BY k.created_at DESC`,
        [workspaceId],
      );
    });
  }

  async createContract(actor: Actor, workspaceId: string, input: z.infer<typeof contractBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.WRITE);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'wty_contract', SVC_PREFIXES);
      await tx.query(
        `INSERT INTO wty_contracts (id, organization_id, workspace_id, number, name, company_id, starts_on, ends_on, visits_included, notes, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, scope.organizationId, workspaceId, number, input.name, input.companyId ?? null, input.startsOn ?? null, input.endsOn ?? null,
          input.visitsIncluded, input.notes ?? null, input.status, actor.userId],
      );
      await svcAudit(tx, scope, 'wty_contract', id, 'created', input, number);
      return { id, number };
    });
  }

  async updateContract(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof contractPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.warranties);
      this.access.require(scope, S.warranties, AccessLevel.UPDATE);
      const rows = await tx.query(
        `UPDATE wty_contracts SET
           name = coalesce($3, name), company_id = coalesce($4, company_id), starts_on = coalesce($5, starts_on),
           ends_on = coalesce($6, ends_on), visits_included = coalesce($7, visits_included), notes = coalesce($8, notes),
           status = coalesce($9, status), updated_at = now()
         WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
        [id, workspaceId, input.name ?? null, input.companyId ?? null, input.startsOn ?? null, input.endsOn ?? null,
          input.visitsIncluded ?? null, input.notes ?? null, input.status ?? null],
      );
      if (!rows[0]) throw new NotFoundError('Service contract', id);
      await svcAudit(tx, scope, 'wty_contract', id, 'updated', input);
      return { id };
    });
  }
}
