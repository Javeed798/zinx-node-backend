import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { contains, json, nextNumber, pageFrom, paged, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import {
  PRIORITIES,
  type ServiceAccess,
  type ServiceScope,
  SVC_PREFIXES,
  SVC_SLUGS as S,
  svcAudit,
  USER_NAME_SQL,
  WORK_ORDER_STATUSES,
  type WorkOrderStatus,
} from '../common.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const uuid = z.string().uuid().nullable().optional();
const stamp = z.string().trim().min(10).max(40).nullable().optional();
const geo = z.coerce.number().min(-180).max(180).nullable().optional();

export const technicianBody = z.object({
  userId: z.string().uuid(),
  skills: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  region: text(80),
  phone: text(40),
  isActive: z.boolean().default(true),
});
export const technicianPatch = technicianBody.partial().omit({ userId: true });

export const workOrderBody = z.object({
  subject: z.string().trim().min(3).max(200),
  description: text(20_000),
  priority: z.enum(PRIORITIES).default('normal'),
  companyId: uuid,
  ticketId: uuid,
  assetId: uuid,
  technicianId: uuid,
  contractId: uuid,
  warrantyClaimId: uuid,
  siteName: text(160),
  siteAddress: text(400),
  scheduledStart: stamp,
  scheduledEnd: stamp,
});
export const workOrderPatch = workOrderBody.partial();
export const workOrderListQuery = z.object({
  status: z.enum(WORK_ORDER_STATUSES).optional(),
  technicianId: z.string().uuid().optional(),
  ticketId: z.string().uuid().optional(),
  open: z.enum(['true', 'false']).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const scheduleBody = z.object({
  technicianId: uuid,
  scheduledStart: stamp,
  scheduledEnd: stamp,
  siteName: text(160),
  siteAddress: text(400),
});
export const dispatchBody = z.object({ note: text(2000) });
export const checkInBody = z.object({
  lat: geo,
  lng: geo,
  note: text(2000),
  clientId: z.string().trim().min(8).max(80).optional(),
});
export const completeBody = z.object({
  resolution: z.string().trim().min(3).max(5000),
  signatureName: z.string().trim().min(2).max(160),
  partsNote: text(2000),
  clientId: z.string().trim().min(8).max(80).optional(),
});
export const noteBody = z.object({
  body: z.string().trim().min(1).max(4000),
  clientId: z.string().trim().min(8).max(80).optional(),
});
export const cancelBody = z.object({ reason: z.string().trim().min(3).max(1000) });
export const syncBody = z.object({
  actions: z
    .array(
      z.object({
        clientId: z.string().trim().min(8).max(80),
        workOrderId: z.string().uuid(),
        action: z.enum(['check_in', 'complete', 'note']),
        payload: z.record(z.string(), z.unknown()).default({}),
      }),
    )
    .max(50),
});
export const fieldLookupQuery = z.object({ q: z.string().trim().max(200).optional() });

const OPEN: WorkOrderStatus[] = ['draft', 'scheduled', 'dispatched', 'in_progress'];

const WO_SELECT = `
  o.id, o.number, o.subject, o.description, o.status, o.priority,
  o.company_id AS "companyId", c.name AS "customerName",
  o.ticket_id AS "ticketId", t.number AS "ticketNumber",
  o.asset_id AS "assetId", a.asset_tag AS "assetTag", a.name AS "assetName",
  o.technician_id AS "technicianId", ${USER_NAME_SQL('u')} AS "technicianName",
  o.contract_id AS "contractId", o.warranty_claim_id AS "warrantyClaimId",
  o.site_name AS "siteName", o.site_address AS "siteAddress",
  o.scheduled_start AS "scheduledStart", o.scheduled_end AS "scheduledEnd",
  o.dispatched_at AS "dispatchedAt", o.checked_in_at AS "checkedInAt",
  o.check_in_lat::float AS "checkInLat", o.check_in_lng::float AS "checkInLng",
  o.completed_at AS "completedAt", o.cancelled_at AS "cancelledAt",
  o.resolution, o.signature_name AS "signatureName", o.parts_note AS "partsNote",
  o.created_at AS "createdAt", o.updated_at AS "updatedAt"`;

const WO_FROM = `
  FROM fsm_work_orders o
  LEFT JOIN crm_companies c ON c.id = o.company_id
  LEFT JOIN svc_tickets t ON t.id = o.ticket_id
  LEFT JOIN peo_assets a ON a.id = o.asset_id
  LEFT JOIN fsm_technicians tech ON tech.id = o.technician_id
  LEFT JOIN core_users u ON u.id = tech.user_id`;

type WorkOrderRow = {
  id: string;
  number: string;
  status: WorkOrderStatus;
  technicianId: string | null;
  contractId: string | null;
};

/** Field service: technicians, dispatch, work orders, and on-site check-in. */
export class FieldService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
  ) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string) {
    return this.access.scope(tx, actor, workspaceId, slug);
  }

  private canDispatch(scope: ServiceScope): boolean {
    return this.access.can(scope, S.field, AccessLevel.WRITE);
  }

  private requireFieldRead(scope: ServiceScope): void {
    if (this.access.can(scope, S.field, AccessLevel.READ) || this.access.can(scope, S.fieldTech, AccessLevel.READ)) return;
    throw new AuthorizationError('SERVICE_FORBIDDEN', 'You do not have permission for field service');
  }

  private async myTechnician(tx: SqlExecutor, workspaceId: string, userId: string) {
    const rows = await tx.query<{ id: string; isActive: boolean }>(
      `SELECT id, is_active AS "isActive" FROM fsm_technicians WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workspaceId, userId],
    );
    return rows[0] ?? null;
  }

  private async requireAssignedOrDispatch(tx: SqlExecutor, scope: ServiceScope, technicianId: string | null): Promise<void> {
    if (this.canDispatch(scope)) return;
    const me = await this.myTechnician(tx, scope.workspaceId, scope.userId);
    if (me?.isActive && technicianId && me.id === technicianId) return;
    throw new AuthorizationError('SERVICE_FORBIDDEN', 'Only the assigned technician or a dispatcher can do this');
  }

  private async event(
    tx: SqlExecutor,
    workspaceId: string,
    workOrderId: string,
    kind: string,
    authorId: string | null,
    body: string | null,
    data: Record<string, unknown> = {},
    clientId: string | null = null,
  ) {
    if (clientId) {
      const seen = await tx.query(`SELECT 1 FROM fsm_work_order_events WHERE workspace_id = $1 AND client_id = $2`, [workspaceId, clientId]);
      if (seen.length) return false;
    }
    await tx.query(
      `INSERT INTO fsm_work_order_events (id, work_order_id, workspace_id, kind, body, data, client_id, author_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), workOrderId, workspaceId, kind, body, json(data), clientId, authorId],
    );
    return true;
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<WorkOrderRow> {
    const rows = await tx.query<WorkOrderRow>(
      `SELECT id, number, status, technician_id AS "technicianId", contract_id AS "contractId"
         FROM fsm_work_orders WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Work order', id);
    return rows[0];
  }

  private nextStatus(technicianId: string | null, scheduledStart: string | null, current: WorkOrderStatus): WorkOrderStatus {
    if (current === 'completed' || current === 'cancelled' || current === 'dispatched' || current === 'in_progress') return current;
    if (technicianId && scheduledStart) return 'scheduled';
    return current === 'scheduled' ? 'draft' : current;
  }

  async technicians(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.requireFieldRead(scope);
      return tx.query(
        `SELECT t.id, t.user_id AS "userId", ${USER_NAME_SQL('u')} AS name, u.email, t.skills, t.region, t.phone, t.is_active AS "isActive",
                (SELECT count(*) FROM fsm_work_orders o WHERE o.technician_id = t.id AND o.deleted_at IS NULL
                   AND o.status IN ('scheduled','dispatched','in_progress'))::int AS "openJobs"
           FROM fsm_technicians t JOIN core_users u ON u.id = t.user_id
          WHERE t.workspace_id = $1 AND t.deleted_at IS NULL
          ORDER BY t.is_active DESC, u.first_name, u.last_name`,
        [workspaceId],
      );
    });
  }

  async saveTechnician(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof technicianBody> | z.infer<typeof technicianPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.access.require(scope, S.field, id ? AccessLevel.UPDATE : AccessLevel.WRITE);
      if (!id) {
        const body = input as z.infer<typeof technicianBody>;
        const member = await tx.query(`SELECT 1 FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, body.userId]);
        if (!member.length) throw new ValidationError({ userId: 'Pick a workspace member' });
        const clash = await tx.query(`SELECT id FROM fsm_technicians WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, body.userId]);
        if (clash.length) throw new ConflictError('TECHNICIAN_EXISTS', 'That person is already a technician');
        id = randomUUID();
        await tx.query(
          `INSERT INTO fsm_technicians (id, organization_id, workspace_id, user_id, skills, region, phone, is_active)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id, scope.organizationId, workspaceId, body.userId, body.skills, body.region ?? null, body.phone ?? null, body.isActive],
        );
      } else {
        const body = input as z.infer<typeof technicianPatch>;
        const rows = await tx.query(
          `UPDATE fsm_technicians SET
             skills = coalesce($3, skills), region = coalesce($4, region), phone = coalesce($5, phone),
             is_active = coalesce($6, is_active), updated_at = now()
           WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
          [id, workspaceId, body.skills ?? null, body.region === undefined ? null : body.region, body.phone === undefined ? null : body.phone, body.isActive ?? null],
        );
        if (!rows.length) throw new NotFoundError('Technician', id);
      }
      await svcAudit(tx, scope, 'fsm_technician', id, 'saved', input as Record<string, unknown>);
      return { id };
    });
  }

  async lookups(actor: Actor, workspaceId: string, query: z.infer<typeof fieldLookupQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.requireFieldRead(scope);
      const like = query.q ? contains(query.q) : null;
      const [assets, members, companies] = await Promise.all([
        tx.query(
          `SELECT id, asset_tag AS tag, name, serial_number AS serial, status
             FROM peo_assets WHERE workspace_id = $1 AND deleted_at IS NULL
               AND ($2::text IS NULL OR asset_tag ILIKE $2 OR name ILIKE $2 OR coalesce(serial_number,'') ILIKE $2)
             ORDER BY asset_tag LIMIT 40`,
          [workspaceId, like],
        ),
        tx.query(
          `SELECT u.id, ${USER_NAME_SQL('u')} AS name, u.email
             FROM core_members m JOIN core_users u ON u.id = m.user_id
            WHERE m.workspace_id = $1 AND m.deleted_at IS NULL AND u.deleted_at IS NULL
              AND ($2::text IS NULL OR u.first_name ILIKE $2 OR u.last_name ILIKE $2 OR u.email ILIKE $2)
            ORDER BY u.first_name, u.last_name LIMIT 40`,
          [workspaceId, like],
        ),
        tx.query(
          `SELECT id, name FROM crm_companies
            WHERE workspace_id = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR name ILIKE $2)
            ORDER BY name LIMIT 40`,
          [workspaceId, like],
        ),
      ]);
      return { assets, members, companies };
    });
  }

  async board(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.access.require(scope, S.field, AccessLevel.READ);
      const jobs = await tx.query(
        `SELECT ${WO_SELECT} ${WO_FROM}
          WHERE o.workspace_id = $1 AND o.deleted_at IS NULL AND o.status = ANY($2::text[])
          ORDER BY array_position(ARRAY['urgent','high','normal','low'], o.priority), o.scheduled_start NULLS LAST, o.created_at`,
        [workspaceId, OPEN],
      );
      const technicians = await tx.query(
        `SELECT t.id, ${USER_NAME_SQL('u')} AS name, t.skills, t.region, t.is_active AS "isActive"
           FROM fsm_technicians t JOIN core_users u ON u.id = t.user_id
          WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.is_active
          ORDER BY u.first_name, u.last_name`,
        [workspaceId],
      );
      const counts = await tx.query<{ draft: number; scheduled: number; dispatched: number; inProgress: number; completedToday: number }>(
        `SELECT
           count(*) FILTER (WHERE status = 'draft')::int AS draft,
           count(*) FILTER (WHERE status = 'scheduled')::int AS scheduled,
           count(*) FILTER (WHERE status = 'dispatched')::int AS dispatched,
           count(*) FILTER (WHERE status = 'in_progress')::int AS "inProgress",
           count(*) FILTER (WHERE status = 'completed' AND completed_at::date = CURRENT_DATE)::int AS "completedToday"
         FROM fsm_work_orders WHERE workspace_id = $1 AND deleted_at IS NULL`,
        [workspaceId],
      );
      return {
        counts: counts[0] ?? { draft: 0, scheduled: 0, dispatched: 0, inProgress: 0, completedToday: 0 },
        unassigned: (jobs as { technicianId: string | null }[]).filter((j) => !j.technicianId),
        jobs,
        technicians,
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof workOrderListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.requireFieldRead(scope);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['o.workspace_id = $1', 'o.deleted_at IS NULL'];
      if (query.status) where.push(`o.status = ${p.add(query.status)}`);
      if (query.technicianId) where.push(`o.technician_id = ${p.add(query.technicianId)}`);
      if (query.ticketId) where.push(`o.ticket_id = ${p.add(query.ticketId)}`);
      if (query.open === 'true') where.push(`o.status = ANY(${p.add(OPEN)}::text[])`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(o.number ILIKE ${t} OR o.subject ILIKE ${t} OR coalesce(c.name,'') ILIKE ${t})`);
      }
      if (!this.canDispatch(scope) && !this.access.can(scope, S.field, AccessLevel.READ)) {
        const me = await this.myTechnician(tx, workspaceId, scope.userId);
        where.push(`o.technician_id = ${p.add(me?.id ?? '00000000-0000-0000-0000-000000000000')}`);
      }
      const rows = await tx.query(
        `SELECT ${WO_SELECT}, count(*) OVER()::int AS "totalCount" ${WO_FROM}
          WHERE ${where.join(' AND ')}
          ORDER BY o.updated_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(
        (rows as Record<string, unknown>[]).map(({ totalCount: _t, ...r }) => r),
        Number((rows[0] as { totalCount?: number } | undefined)?.totalCount ?? 0),
        page,
      );
    });
  }

  async mine(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fieldTech);
      this.requireFieldRead(scope);
      const me = await this.myTechnician(tx, workspaceId, scope.userId);
      if (!me) return { technician: null, jobs: [] };
      const jobs = await tx.query(
        `SELECT ${WO_SELECT} ${WO_FROM}
          WHERE o.workspace_id = $1 AND o.deleted_at IS NULL AND o.technician_id = $2
            AND o.status IN ('scheduled','dispatched','in_progress')
          ORDER BY o.scheduled_start NULLS LAST, o.created_at`,
        [workspaceId, me.id],
      );
      return { technician: me, jobs };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.requireFieldRead(scope);
      const rows = await tx.query(`SELECT ${WO_SELECT} ${WO_FROM} WHERE o.id = $1 AND o.workspace_id = $2 AND o.deleted_at IS NULL`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Work order', id);
      const row = rows[0] as { technicianId: string | null };
      if (!this.access.can(scope, S.field, AccessLevel.READ)) {
        const me = await this.myTechnician(tx, workspaceId, scope.userId);
        if (!me || me.id !== row.technicianId) throw new NotFoundError('Work order', id);
      }
      const events = await tx.query(
        `SELECT e.id, e.kind, e.body, e.data, e.client_id AS "clientId", e.author_id AS "authorId",
                ${USER_NAME_SQL('u')} AS "authorName", e.created_at AS "createdAt"
           FROM fsm_work_order_events e LEFT JOIN core_users u ON u.id = e.author_id
          WHERE e.work_order_id = $1 ORDER BY e.created_at`,
        [id],
      );
      return { ...rows[0], events };
    });
  }

  async create(actor: Actor, workspaceId: string, input: z.infer<typeof workOrderBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.access.require(scope, S.field, AccessLevel.WRITE);
      return this.insert(tx, scope, input);
    });
  }

  async fromTicket(actor: Actor, workspaceId: string, ticketId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.access.require(scope, S.field, AccessLevel.WRITE);
      const tickets = await tx.query<{
        id: string; number: string; subject: string; description: string | null; priority: string;
        companyId: string | null; itemName: string | null;
      }>(
        `SELECT t.id, t.number, t.subject, t.description, t.priority, t.company_id AS "companyId", i.name AS "itemName"
           FROM svc_tickets t LEFT JOIN scm_items i ON i.id = t.item_id
          WHERE t.id = $1 AND t.workspace_id = $2 AND t.deleted_at IS NULL`,
        [ticketId, workspaceId],
      );
      const ticket = tickets[0];
      if (!ticket) throw new NotFoundError('Ticket', ticketId);
      const open = await tx.query<{ id: string; number: string }>(
        `SELECT id, number FROM fsm_work_orders WHERE workspace_id = $1 AND ticket_id = $2 AND deleted_at IS NULL AND status = ANY($3::text[]) LIMIT 1`,
        [workspaceId, ticketId, OPEN],
      );
      if (open[0]) throw new ConflictError('WORK_ORDER_OPEN', `${open[0].number} is already open for this ticket`);
      return this.insert(tx, scope, {
        subject: ticket.subject,
        description: ticket.description,
        priority: PRIORITIES.includes(ticket.priority as (typeof PRIORITIES)[number]) ? (ticket.priority as (typeof PRIORITIES)[number]) : 'normal',
        companyId: ticket.companyId,
        ticketId: ticket.id,
        siteName: ticket.itemName,
      });
    });
  }

  private async insert(tx: SqlExecutor, scope: ServiceScope, input: z.infer<typeof workOrderBody>) {
    await this.assertRefs(tx, scope.workspaceId, input);
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'fsm_work_order', SVC_PREFIXES);
    const status = input.technicianId && input.scheduledStart ? 'scheduled' : 'draft';
    await tx.query(
      `INSERT INTO fsm_work_orders (
         id, organization_id, workspace_id, number, subject, description, status, priority,
         company_id, ticket_id, asset_id, technician_id, contract_id, warranty_claim_id,
         site_name, site_address, scheduled_start, scheduled_end, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        id, scope.organizationId, scope.workspaceId, number, input.subject, input.description ?? null, status, input.priority,
        input.companyId ?? null, input.ticketId ?? null, input.assetId ?? null, input.technicianId ?? null, input.contractId ?? null,
        input.warrantyClaimId ?? null, input.siteName ?? null, input.siteAddress ?? null, input.scheduledStart ?? null, input.scheduledEnd ?? null, scope.userId,
      ],
    );
    await this.event(tx, scope.workspaceId, id, 'status', scope.userId, `Opened ${number}`, { to: status });
    if (input.ticketId) {
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
         VALUES ($1,$2,$3,'note',$4,$5,$6)`,
        [randomUUID(), input.ticketId, scope.workspaceId, `Raised field work order ${number}`, json({ workOrderId: id, number }), scope.userId],
      );
    }
    await svcAudit(tx, scope, 'fsm_work_order', id, 'created', input, number);
    return { id, number, status };
  }

  private async assertRefs(tx: SqlExecutor, workspaceId: string, input: { companyId?: string | null; ticketId?: string | null; assetId?: string | null; technicianId?: string | null; contractId?: string | null; warrantyClaimId?: string | null }) {
    if (input.companyId) {
      const rows = await tx.query(`SELECT 1 FROM crm_companies WHERE id = $1 AND workspace_id = $2`, [input.companyId, workspaceId]);
      if (!rows.length) throw new ValidationError({ companyId: 'Unknown customer' });
    }
    if (input.ticketId) {
      const rows = await tx.query(`SELECT 1 FROM svc_tickets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.ticketId, workspaceId]);
      if (!rows.length) throw new ValidationError({ ticketId: 'Unknown ticket' });
    }
    if (input.assetId) {
      const rows = await tx.query(`SELECT 1 FROM peo_assets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.assetId, workspaceId]);
      if (!rows.length) throw new ValidationError({ assetId: 'Unknown asset' });
    }
    if (input.technicianId) {
      const rows = await tx.query(`SELECT 1 FROM fsm_technicians WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND is_active`, [input.technicianId, workspaceId]);
      if (!rows.length) throw new ValidationError({ technicianId: 'Unknown technician' });
    }
    if (input.contractId) {
      const rows = await tx.query(`SELECT 1 FROM wty_contracts WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.contractId, workspaceId]);
      if (!rows.length) throw new ValidationError({ contractId: 'Unknown service contract' });
    }
    if (input.warrantyClaimId) {
      const rows = await tx.query(`SELECT 1 FROM wty_claims WHERE id = $1 AND workspace_id = $2`, [input.warrantyClaimId, workspaceId]);
      if (!rows.length) throw new ValidationError({ warrantyClaimId: 'Unknown warranty claim' });
    }
  }

  async update(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof workOrderPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.access.require(scope, S.field, AccessLevel.UPDATE);
      const row = await this.lock(tx, workspaceId, id);
      if (!OPEN.includes(row.status) || row.status === 'in_progress') throw new ConflictError('WORK_ORDER_STATE', `${row.number} is ${row.status}`);
      await this.assertRefs(tx, workspaceId, input);
      const current = await tx.query<{ technicianId: string | null; scheduledStart: string | null }>(
        `SELECT technician_id AS "technicianId", scheduled_start::text AS "scheduledStart" FROM fsm_work_orders WHERE id = $1`,
        [id],
      );
      const technicianId = input.technicianId === undefined ? current[0]?.technicianId ?? null : input.technicianId;
      const scheduledStart = input.scheduledStart === undefined ? current[0]?.scheduledStart ?? null : input.scheduledStart;
      const status = this.nextStatus(technicianId, scheduledStart, row.status);
      await tx.query(
        `UPDATE fsm_work_orders SET
           subject = coalesce($3, subject), description = coalesce($4, description), priority = coalesce($5, priority),
           company_id = coalesce($6, company_id), ticket_id = coalesce($7, ticket_id), asset_id = coalesce($8, asset_id),
           technician_id = CASE WHEN $9::boolean THEN $10 ELSE technician_id END,
           contract_id = coalesce($11, contract_id), site_name = coalesce($12, site_name), site_address = coalesce($13, site_address),
           scheduled_start = CASE WHEN $14::boolean THEN $15::timestamptz ELSE scheduled_start END,
           scheduled_end = CASE WHEN $16::boolean THEN $17::timestamptz ELSE scheduled_end END,
           status = $18, updated_at = now()
         WHERE id = $1 AND workspace_id = $2`,
        [
          id, workspaceId, input.subject ?? null, input.description === undefined ? null : input.description, input.priority ?? null,
          input.companyId ?? null, input.ticketId ?? null, input.assetId ?? null,
          input.technicianId !== undefined, input.technicianId ?? null, input.contractId ?? null, input.siteName ?? null, input.siteAddress ?? null,
          input.scheduledStart !== undefined, input.scheduledStart ?? null, input.scheduledEnd !== undefined, input.scheduledEnd ?? null, status,
        ],
      );
      if (input.technicianId !== undefined) await this.event(tx, workspaceId, id, 'assignment', actor.userId, null, { to: input.technicianId });
      if (input.scheduledStart !== undefined) await this.event(tx, workspaceId, id, 'schedule', actor.userId, null, { start: input.scheduledStart, end: input.scheduledEnd });
      await svcAudit(tx, scope, 'fsm_work_order', id, 'updated', input, row.number);
      return this.snapshot(tx, workspaceId, id);
    });
  }

  async schedule(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof scheduleBody>) {
    return this.update(actor, workspaceId, id, input);
  }

  async dispatch(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof dispatchBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.access.require(scope, S.field, AccessLevel.WRITE);
      const row = await this.lock(tx, workspaceId, id);
      if (!['draft', 'scheduled'].includes(row.status)) throw new ConflictError('WORK_ORDER_STATE', `${row.number} is ${row.status}`);
      if (!row.technicianId) throw new ConflictError('WORK_ORDER_UNASSIGNED', 'Assign a technician before dispatching');
      await tx.query(`UPDATE fsm_work_orders SET status = 'dispatched', dispatched_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await this.event(tx, workspaceId, id, 'dispatch', actor.userId, input.note ?? `Dispatched ${row.number}`, { from: row.status, to: 'dispatched' });
      await svcAudit(tx, scope, 'fsm_work_order', id, 'dispatched', input, row.number);
      return this.snapshot(tx, workspaceId, id);
    });
  }

  async checkIn(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof checkInBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fieldTech);
      this.requireFieldRead(scope);
      if (input.clientId) {
        const seen = await tx.query(`SELECT 1 FROM fsm_work_order_events WHERE workspace_id = $1 AND client_id = $2`, [workspaceId, input.clientId]);
        if (seen.length) return this.snapshot(tx, workspaceId, id);
      }
      const row = await this.lock(tx, workspaceId, id);
      await this.requireAssignedOrDispatch(tx, scope, row.technicianId);
      if (!['scheduled', 'dispatched', 'in_progress'].includes(row.status)) throw new ConflictError('WORK_ORDER_STATE', `${row.number} is ${row.status}`);
      await tx.query(
        `UPDATE fsm_work_orders SET status = 'in_progress', checked_in_at = coalesce(checked_in_at, now()),
                check_in_lat = coalesce($2, check_in_lat), check_in_lng = coalesce($3, check_in_lng), updated_at = now()
          WHERE id = $1`,
        [id, input.lat ?? null, input.lng ?? null],
      );
      await this.event(tx, workspaceId, id, 'check_in', actor.userId, input.note ?? 'Checked in on site', { lat: input.lat ?? null, lng: input.lng ?? null }, input.clientId ?? null);
      await svcAudit(tx, scope, 'fsm_work_order', id, 'checked_in', input, row.number);
      return this.snapshot(tx, workspaceId, id);
    });
  }

  async complete(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof completeBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fieldTech);
      this.requireFieldRead(scope);
      if (input.clientId) {
        const seen = await tx.query(`SELECT 1 FROM fsm_work_order_events WHERE workspace_id = $1 AND client_id = $2`, [workspaceId, input.clientId]);
        if (seen.length) return this.snapshot(tx, workspaceId, id);
      }
      const row = await this.lock(tx, workspaceId, id);
      await this.requireAssignedOrDispatch(tx, scope, row.technicianId);
      if (row.status !== 'in_progress') throw new ConflictError('WORK_ORDER_STATE', 'Check in before completing the visit');
      await tx.query(
        `UPDATE fsm_work_orders SET status = 'completed', completed_at = now(), resolution = $2, signature_name = $3, parts_note = $4, updated_at = now() WHERE id = $1`,
        [id, input.resolution, input.signatureName, input.partsNote ?? null],
      );
      if (row.contractId) {
        await tx.query(`UPDATE wty_contracts SET visits_used = visits_used + 1, updated_at = now() WHERE id = $1 AND deleted_at IS NULL`, [row.contractId]);
      }
      await this.event(tx, workspaceId, id, 'complete', actor.userId, input.resolution, { signatureName: input.signatureName, partsNote: input.partsNote ?? null }, input.clientId ?? null);
      await svcAudit(tx, scope, 'fsm_work_order', id, 'completed', input, row.number);
      return this.snapshot(tx, workspaceId, id);
    });
  }

  async note(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof noteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fieldTech);
      this.requireFieldRead(scope);
      const row = await this.lock(tx, workspaceId, id);
      await this.requireAssignedOrDispatch(tx, scope, row.technicianId);
      await this.event(tx, workspaceId, id, 'note', actor.userId, input.body, {}, input.clientId ?? null);
      return this.snapshot(tx, workspaceId, id);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.field);
      this.access.require(scope, S.field, AccessLevel.UPDATE);
      const row = await this.lock(tx, workspaceId, id);
      if (!OPEN.includes(row.status)) throw new ConflictError('WORK_ORDER_STATE', `${row.number} is ${row.status}`);
      await tx.query(`UPDATE fsm_work_orders SET status = 'cancelled', cancelled_at = now(), resolution = $2, updated_at = now() WHERE id = $1`, [id, `Cancelled: ${reason}`]);
      await this.event(tx, workspaceId, id, 'status', actor.userId, reason, { from: row.status, to: 'cancelled' });
      await svcAudit(tx, scope, 'fsm_work_order', id, 'cancelled', { reason }, row.number);
      return this.snapshot(tx, workspaceId, id);
    });
  }

  async sync(actor: Actor, workspaceId: string, input: z.infer<typeof syncBody>) {
    const results: { clientId: string; ok: boolean; error?: string }[] = [];
    for (const action of input.actions) {
      try {
        if (action.action === 'check_in') await this.checkIn(actor, workspaceId, action.workOrderId, checkInBody.parse({ ...action.payload, clientId: action.clientId }));
        else if (action.action === 'complete') await this.complete(actor, workspaceId, action.workOrderId, completeBody.parse({ ...action.payload, clientId: action.clientId }));
        else await this.note(actor, workspaceId, action.workOrderId, noteBody.parse({ ...action.payload, clientId: action.clientId }));
        results.push({ clientId: action.clientId, ok: true });
      } catch (error) {
        results.push({ clientId: action.clientId, ok: false, error: error instanceof Error ? error.message : 'Sync failed' });
      }
    }
    return { results };
  }

  private async snapshot(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query(`SELECT ${WO_SELECT} ${WO_FROM} WHERE o.id = $1 AND o.workspace_id = $2`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Work order', id);
    const events = await tx.query(
      `SELECT e.id, e.kind, e.body, e.data, e.author_id AS "authorId", ${USER_NAME_SQL('u')} AS "authorName", e.created_at AS "createdAt"
         FROM fsm_work_order_events e LEFT JOIN core_users u ON u.id = e.author_id
        WHERE e.work_order_id = $1 ORDER BY e.created_at`,
      [id],
    );
    return { ...rows[0], events };
  }
}
