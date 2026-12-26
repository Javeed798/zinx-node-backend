import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PermissionService } from '../../rbac/permission-service.js';
import { ISO_DATE, priceLine, SLS_PREFIXES, SLS_SLUGS, totals } from '../../sales/common.js';
import { loadSettings } from '../../supply/access.js';
import { addDaysIso, audit, contains, money, nextNumber, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type Priority, type ServiceAccess, type ServiceScope, SVC_SLUGS as S, USER_NAME_SQL } from '../common.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const escalateBody = z.object({
  projectId: z.string().uuid(),
  name: z.string().trim().min(1).max(300).optional(),
  assigneeId: z.string().uuid().nullable().optional(),
  dueOn: z.string().regex(ISO_DATE).nullable().optional(),
  note: text(4000),
});
export const timeBody = z.object({
  minutes: z.coerce.number().int().min(1).max(1440),
  workDate: z.string().regex(ISO_DATE).optional(),
  description: text(1000),
  billable: z.boolean().default(true),
  rate: z.coerce.number().min(0).max(1e7).nullable().optional(),
});
export const billingQuery = z.object({ companyId: z.string().uuid().optional() });
export const serviceInvoiceBody = z.object({
  companyId: z.string().uuid(),
  entryIds: z.array(z.string().uuid()).max(2000).optional(),
  taxRate: z.coerce.number().min(0).max(100).default(0),
  groupBy: z.enum(['ticket', 'entry']).default('ticket'),
  issuedOn: z.string().regex(ISO_DATE).optional(),
  dueOn: z.string().regex(ISO_DATE).nullable().optional(),
  notes: text(4000),
  draft: z.boolean().default(false),
});

const PRIORITY_MAP: Record<Priority, string> = { low: 'low', normal: 'medium', high: 'high', urgent: 'urgent' };
const BILLED = (e: string) => `EXISTS (SELECT 1 FROM crm_invoices v WHERE v.id = ${e}.invoice_id AND v.status <> 'void' AND v.deleted_at IS NULL)`;
const PROJECT_VISIBLE = (p: string, user: string) => `(${p}.owner_user_id = ${user}
  OR EXISTS (SELECT 1 FROM prj_members m WHERE m.project_id = ${p}.id AND m.user_id = ${user})
  OR EXISTS (SELECT 1 FROM wrk_team_projects tp JOIN wrk_team_members tm ON tm.team_id = tp.team_id WHERE tp.project_id = ${p}.id AND tm.user_id = ${user}))`;

/** Linked Work tasks and logged time for one ticket; shared with the ticket detail view. */
export async function ticketWork(tx: SqlExecutor, ticketId: string) {
  const tasks = await tx.query(
    `SELECT k.id, k.name, k.project_id AS "projectId", p.name AS "projectName", p.code AS "projectCode",
            st.name AS "statusName", st.code AS "statusCode", k.completed_at AS "completedAt", k.due_on::text AS "dueOn",
            k.assignee_id AS "assigneeId", ${USER_NAME_SQL('a')} AS "assigneeName", l.created_at AS "linkedAt"
       FROM svc_ticket_tasks l
       JOIN prj_tasks k ON k.id = l.task_id
       JOIN prj_projects p ON p.id = k.project_id
       JOIN cfg_options st ON st.id = k.status_id
       LEFT JOIN core_users a ON a.id = k.assignee_id
      WHERE l.ticket_id = $1 AND k.deleted_at IS NULL
      ORDER BY l.created_at`,
    [ticketId],
  );
  const time = await tx.query<{ minutes: number; billable: boolean; rate: number | null; billed: boolean }>(
    `SELECT e.id, e.work_date::text AS "workDate", e.minutes, e.description, e.billable, e.rate::float AS rate,
            round(e.minutes / 60.0 * coalesce(e.rate, 0), 2)::float AS amount, ${BILLED('e')} AS billed,
            e.user_id AS "userId", ${USER_NAME_SQL('u')} AS "userName", e.created_at AS "createdAt"
       FROM svc_time_entries e LEFT JOIN core_users u ON u.id = e.user_id
      WHERE e.ticket_id = $1 AND e.deleted_at IS NULL
      ORDER BY e.work_date DESC, e.created_at DESC`,
    [ticketId],
  );
  const totalMinutes = time.reduce((a, e) => a + e.minutes, 0);
  const billableMinutes = time.filter((e) => e.billable).reduce((a, e) => a + e.minutes, 0);
  const unbilled = money(time.filter((e) => e.billable && !e.billed).reduce((a, e) => a + (e.minutes / 60) * (e.rate ?? 0), 0));
  return { tasks, time, timeSummary: { totalMinutes, billableMinutes, unbilled } };
}

/** Escalating tickets into Work project tasks, logging time on tickets, and billing that time to customers. */
export class ServiceWorkService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
    private readonly permissions: PermissionService,
  ) {}

  private async invoiceLevel(scope: ServiceScope) {
    if (scope.privileged) return AccessLevel.ALL;
    const levels = await this.permissions.levelsForUser(scope.actor);
    return levels[SLS_SLUGS.invoices] ?? 0;
  }

  // ---- escalation

  async projects(actor: Actor, workspaceId: string, q: string | undefined) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const p = new Params([workspaceId]);
      const where = ['p.workspace_id = $1', 'p.deleted_at IS NULL', `st.code NOT IN ('completed','archived')`];
      if (!scope.privileged) where.push(PROJECT_VISIBLE('p', p.add(actor.userId)));
      if (q) {
        const t = p.add(contains(q));
        where.push(`(p.name ILIKE ${t} OR p.code ILIKE ${t})`);
      }
      return tx.query(
        `SELECT p.id, p.name, p.code FROM prj_projects p JOIN cfg_options st ON st.id = p.status_id
          WHERE ${where.join(' AND ')} ORDER BY p.name LIMIT 50`,
        p.values,
      );
    });
  }

  /** Creates a task in a Work project from the ticket and links the two; the ticket gets an internal note. */
  async escalate(actor: Actor, workspaceId: string, ticketId: string, body: z.infer<typeof escalateBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      this.access.require(scope, S.tickets, AccessLevel.WRITE, 'You cannot escalate tickets');
      const ticket = await this.lockTicket(tx, workspaceId, ticketId);
      if (ticket.status === 'closed') throw new ConflictError('SVC_TICKET_CLOSED', 'Reopen the ticket before escalating it');

      const p = new Params([workspaceId, body.projectId]);
      const visible = scope.privileged ? '' : `AND ${PROJECT_VISIBLE('p', p.add(actor.userId))}`;
      const [project] = await tx.query<{ id: string; name: string; code: string }>(
        `SELECT p.id, p.name, p.code FROM prj_projects p WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL ${visible}`,
        p.values,
      );
      if (!project) throw new ValidationError({ projectId: 'Pick a project you are on in this workspace' });
      if (body.assigneeId) {
        const [m] = await tx.query(
          `SELECT 1 FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
          [workspaceId, body.assigneeId],
        );
        if (!m) throw new ValidationError({ assigneeId: 'Pick someone in this workspace' });
      }

      const option = async (kind: string, code: string) => {
        const [row] = await tx.query<{ id: string }>(
          `SELECT id FROM cfg_options WHERE kind = $1 AND code = $2 AND deleted_at IS NULL AND (organization_id IS NULL OR organization_id = $3)
            ORDER BY organization_id NULLS LAST LIMIT 1`,
          [kind, code, scope.organizationId],
        );
        if (!row) throw new ConflictError('SVC_TASK_OPTIONS', `Work is missing the "${code}" ${kind.replace('_', ' ')} option`);
        return row.id;
      };
      const typeId = await option('task_type', 'bug').catch(() => option('task_type', 'task'));
      const statusId = await option('status', 'planned');
      const priorityId = await option('priority', PRIORITY_MAP[ticket.priority]);

      const taskId = randomUUID();
      const description = [
        `Escalated from service ticket ${ticket.number}${ticket.customerName ? ` (${ticket.customerName})` : ''}.`,
        body.note ?? null,
        ticket.description ? `---\n${ticket.description}` : null,
      ].filter(Boolean).join('\n\n');
      await tx.query(
        `INSERT INTO prj_tasks (id, project_id, name, description, task_type_id, status_id, priority_id, assignee_id, assigned_by, due_on, position, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                 coalesce((SELECT max(position) + 1 FROM prj_tasks WHERE project_id = $2 AND deleted_at IS NULL), 0), $11)`,
        [taskId, project.id, body.name ?? `[${ticket.number}] ${ticket.subject}`.slice(0, 300), description.slice(0, 20000), typeId, statusId, priorityId,
          body.assigneeId ?? null, body.assigneeId ? actor.userId : null, body.dueOn ?? null, actor.userId],
      );
      await tx.query(
        `INSERT INTO svc_ticket_tasks (ticket_id, task_id, project_id, workspace_id, created_by) VALUES ($1,$2,$3,$4,$5)`,
        [ticketId, taskId, project.id, workspaceId, actor.userId],
      );
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id) VALUES ($1,$2,$3,'link',$4,$5::jsonb,$6)`,
        [randomUUID(), ticketId, workspaceId, body.note ?? null, JSON.stringify({ taskId, projectId: project.id, projectCode: project.code, action: 'escalated' }), actor.userId],
      );
      await tx.query(`UPDATE svc_tickets SET status = CASE WHEN status = 'new' THEN 'open' ELSE status END, updated_at = now() WHERE id = $1`, [ticketId]);
      await this.audit(tx, scope, 'svc_ticket', ticketId, 'escalated', { taskId, projectId: project.id }, ticket.number);
      return { taskId, projectId: project.id, ...(await ticketWork(tx, ticketId)) };
    });
  }

  // ---- time

  async logTime(actor: Actor, workspaceId: string, ticketId: string, body: z.infer<typeof timeBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      this.access.require(scope, S.tickets, AccessLevel.WRITE, 'You cannot log time on tickets');
      const ticket = await this.lockTicket(tx, workspaceId, ticketId);
      if (body.billable && body.rate == null) throw new ValidationError({ rate: 'Billable time needs an hourly rate' });
      if (body.billable && !ticket.companyId) throw new ValidationError({ billable: 'Link the ticket to a customer before logging billable time' });
      const workDate = body.workDate ?? todayIso();
      if (workDate > addDaysIso(todayIso(), 1)) throw new ValidationError({ workDate: 'Time cannot be logged in the future' });
      const id = randomUUID();
      await tx.query(
        `INSERT INTO svc_time_entries (id, organization_id, workspace_id, ticket_id, user_id, work_date, minutes, description, billable, rate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, scope.organizationId, workspaceId, ticketId, actor.userId, workDate, body.minutes, body.description ?? null, body.billable, body.rate ?? null],
      );
      await this.audit(tx, scope, 'svc_ticket', ticketId, 'time_logged', { minutes: body.minutes, billable: body.billable }, ticket.number);
      return ticketWork(tx, ticketId);
    });
  }

  async deleteTime(actor: Actor, workspaceId: string, ticketId: string, entryId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const ticket = await this.lockTicket(tx, workspaceId, ticketId);
      const [entry] = await tx.query<{ userId: string; billed: boolean }>(
        `SELECT e.user_id AS "userId", ${BILLED('e')} AS billed FROM svc_time_entries e
          WHERE e.id = $1 AND e.ticket_id = $2 AND e.deleted_at IS NULL FOR UPDATE OF e`,
        [entryId, ticketId],
      );
      if (!entry) throw new NotFoundError('Time entry', entryId);
      if (entry.billed) throw new ConflictError('SVC_TIME_BILLED', 'This time is on an invoice; void the invoice first');
      if (entry.userId !== actor.userId && !this.access.can(scope, S.tickets, AccessLevel.UPDATE)) {
        throw new AuthorizationError('SERVICE_FORBIDDEN', 'You can only remove your own time');
      }
      await tx.query(`UPDATE svc_time_entries SET deleted_at = now() WHERE id = $1`, [entryId]);
      await this.audit(tx, scope, 'svc_ticket', ticketId, 'time_removed', { entryId }, ticket.number);
      return ticketWork(tx, ticketId);
    });
  }

  // ---- billing

  /** Unbilled billable ticket time, grouped by customer (or one customer's entries). */
  async billing(actor: Actor, workspaceId: string, query: z.infer<typeof billingQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.billing);
      const settings = await loadSettings(tx, workspaceId);
      const canBill = this.access.can(scope, S.billing, AccessLevel.UPDATE) && (await this.invoiceLevel(scope)) >= AccessLevel.WRITE;
      const customers = await tx.query(
        `SELECT t.company_id AS "companyId", c.name AS "customerName", count(*)::int AS entries, count(DISTINCT t.id)::int AS tickets,
                sum(e.minutes)::int AS minutes, round(sum(e.minutes / 60.0 * e.rate), 2)::float AS amount, min(e.work_date)::text AS "oldest"
           FROM svc_time_entries e JOIN svc_tickets t ON t.id = e.ticket_id JOIN crm_companies c ON c.id = t.company_id
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.billable AND t.deleted_at IS NULL AND NOT ${BILLED('e')}
          GROUP BY t.company_id, c.name ORDER BY amount DESC`,
        [workspaceId],
      );
      const entries = query.companyId ? await this.unbilled(tx, workspaceId, query.companyId) : [];
      const [recent] = await tx.query<{ billed: number; invoices: number }>(
        `SELECT coalesce(sum(v.amount), 0)::float AS billed, count(DISTINCT v.id)::int AS invoices
           FROM crm_invoices v WHERE v.workspace_id = $1 AND v.deleted_at IS NULL AND v.status <> 'void' AND v.created_at > now() - interval '30 days'
            AND EXISTS (SELECT 1 FROM svc_time_entries e WHERE e.invoice_id = v.id)`,
        [workspaceId],
      );
      return { currency: settings.baseCurrency, canBill, customers, entries, last30: recent ?? { billed: 0, invoices: 0 } };
    });
  }

  private unbilled(tx: SqlExecutor, workspaceId: string, companyId: string, ids?: string[], lock = false) {
    return tx.query<{ id: string; ticketId: string; ticketNumber: string; subject: string; workDate: string; minutes: number; rate: number; amount: number;
      description: string | null; userName: string | null }>(
      `SELECT e.id, t.id AS "ticketId", t.number AS "ticketNumber", t.subject, e.work_date::text AS "workDate", e.minutes, e.rate::float AS rate,
              round(e.minutes / 60.0 * e.rate, 2)::float AS amount, e.description, ${USER_NAME_SQL('u')} AS "userName"
         FROM svc_time_entries e JOIN svc_tickets t ON t.id = e.ticket_id LEFT JOIN core_users u ON u.id = e.user_id
        WHERE e.workspace_id = $1 AND t.company_id = $2 AND e.deleted_at IS NULL AND e.billable AND t.deleted_at IS NULL AND NOT ${BILLED('e')}
              ${ids ? 'AND e.id = ANY($3::uuid[])' : ''}
        ORDER BY t.number, e.work_date
        ${lock ? 'FOR UPDATE OF e' : ''}`,
      ids ? [workspaceId, companyId, ids] : [workspaceId, companyId],
    );
  }

  /** Invoices a customer's unbilled ticket time through the Sales invoice table, so it reaches AR and the ledger. */
  async invoice(actor: Actor, workspaceId: string, body: z.infer<typeof serviceInvoiceBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.billing);
      if (!this.access.can(scope, S.billing, AccessLevel.UPDATE) || (await this.invoiceLevel(scope)) < AccessLevel.WRITE) {
        throw new AuthorizationError('SERVICE_FORBIDDEN', 'Billing service time needs service billing and invoicing access');
      }
      const [company] = await tx.query<{ id: string; terms: number | null; contactId: string | null }>(
        `SELECT c.id, (SELECT payment_terms_days FROM sls_customer_terms WHERE company_id = c.id) AS terms,
                (SELECT ct.id FROM crm_contacts ct WHERE ct.company_id = c.id AND ct.deleted_at IS NULL ORDER BY ct.created_at LIMIT 1) AS "contactId"
           FROM crm_companies c WHERE c.id = $1 AND c.workspace_id = $2 AND c.deleted_at IS NULL FOR UPDATE OF c`,
        [body.companyId, workspaceId],
      );
      if (!company) throw new NotFoundError('Customer', body.companyId);
      const entries = await this.unbilled(tx, workspaceId, body.companyId, body.entryIds, true);
      if (body.entryIds && entries.length !== new Set(body.entryIds).size) {
        throw new ConflictError('SVC_TIME_UNAVAILABLE', 'Some entries are already billed, not billable, or belong to another customer');
      }
      if (!entries.length) throw new ConflictError('SVC_NOTHING_TO_BILL', 'This customer has no unbilled service time');

      const groups = new Map<string, typeof entries>();
      for (const e of entries) {
        const key = body.groupBy === 'entry' ? e.id : `${e.ticketId}|${e.rate}`;
        groups.set(key, [...(groups.get(key) ?? []), e]);
      }
      const lines = [...groups.values()].map((g) => {
        const first = g[0]!;
        const hours = Math.round((g.reduce((a, e) => a + e.minutes, 0) / 60) * 100) / 100;
        const label = body.groupBy === 'entry'
          ? `${first.ticketNumber} · ${first.workDate}${first.userName ? ` · ${first.userName}` : ''}${first.description ? ` — ${first.description}` : ''}`
          : `${first.ticketNumber} · ${first.subject} — support time`;
        return { description: label.slice(0, 500), quantity: hours, unitPrice: first.rate, discountPct: 0, taxRate: body.taxRate, ids: g.map((e) => e.id) };
      }).filter((l) => l.quantity > 0);
      const t = totals(lines);
      if (t.total <= 0) throw new ConflictError('SVC_NOTHING_TO_BILL', 'The selected time has no billable value');

      const settings = await loadSettings(tx, workspaceId);
      const issuedOn = body.issuedOn ?? todayIso();
      const dueOn = body.dueOn === undefined ? addDaysIso(issuedOn, company.terms ?? 30) : body.dueOn;
      const invoiceId = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'sls_invoice', { ...SLS_PREFIXES, ...settings.prefixes });
      await tx.query(
        `INSERT INTO crm_invoices (id, workspace_id, company_id, contact_id, invoice_number, amount, subtotal, tax_total, currency, status,
                                   due_on, notes, owner_user_id, issued_on)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [invoiceId, workspaceId, company.id, company.contactId, number, t.total, t.subtotal, t.tax, settings.baseCurrency, body.draft ? 'draft' : 'sent',
          dueOn, body.notes ?? 'Support services', actor.userId, issuedOn],
      );
      for (const [i, l] of lines.entries()) {
        const amounts = priceLine(l);
        await tx.query(
          `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10)`,
          [randomUUID(), invoiceId, workspaceId, i + 1, l.description, l.quantity, l.unitPrice, l.taxRate, amounts.net, amounts.tax],
        );
      }
      await tx.query(`UPDATE svc_time_entries SET invoice_id = $1 WHERE id = ANY($2::uuid[])`, [invoiceId, entries.map((e) => e.id)]);
      await this.audit(tx, scope, 'sls_invoice', invoiceId, body.draft ? 'drafted' : 'issued', { source: 'service_time', entries: entries.length, total: t.total }, number);
      return { invoiceId, number, total: t.total, entries: entries.length };
    });
  }

  // ---- helpers

  private async lockTicket(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; number: string; subject: string; description: string | null; status: string; priority: Priority;
      companyId: string | null; customerName: string | null }>(
      `SELECT t.id, t.number, t.subject, t.description, t.status, t.priority, t.company_id AS "companyId", c.name AS "customerName"
         FROM svc_tickets t LEFT JOIN crm_companies c ON c.id = t.company_id
        WHERE t.id = $1 AND t.workspace_id = $2 AND t.deleted_at IS NULL FOR UPDATE OF t`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Ticket', id);
    return row;
  }

  private audit(tx: SqlExecutor, scope: ServiceScope, entity: string, entityId: string, action: string, data: Record<string, unknown>, ref: string) {
    return audit(tx, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      actor: { type: 'user', id: scope.userId },
      entity,
      entityId,
      entityRef: ref,
      action,
      data,
    });
  }
}
