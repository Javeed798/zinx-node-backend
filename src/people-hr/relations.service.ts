import type { z } from 'zod';

import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { optionalPage, pageMeta } from '../http/page.js';
import { pagedQuery, statsOver } from '../platform/sql/paged.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { Actor } from '../types/actor.js';
import {
  EMPLOYEE_NAME,
  HR_SLUGS,
  employeeRef,
  hrScope,
  newId,
  one,
  pageUrl,
  recordAudit,
  requireHr,
  requireSelf,
  type HrDeps,
  type HrScope,
} from './kit.js';
import type {
  caseBody,
  caseNoteBody,
  casePatch,
  expiryScanBody,
  issueLetterBody,
  letterTemplateBody,
  letterTemplatePatch,
  listQuery,
} from './schemas.js';

/** Kinds an employee may raise themselves; the rest are opened by HR. */
const SELF_SERVICE_KINDS = ['grievance'];
/** Cases whose subject is told about them (shared notes and outcome only). */
const SUBJECT_VISIBLE_KINDS = ['disciplinary', 'performance_improvement'];

export const DEFAULT_LETTERS = [
  {
    name: 'Employment verification',
    kind: 'employment',
    body: `{{today}}

To whom it may concern,

This is to confirm that {{employee.fullName}} has been employed with {{organization.name}} since {{employee.joinDate}} and currently works as {{employee.jobTitle}}.

This letter is issued at the employee's request.

{{issuer.name}}
Human Resources, {{organization.name}}`,
  },
  {
    name: 'Salary certificate',
    kind: 'salary',
    body: `{{today}}

To whom it may concern,

This is to certify that {{employee.fullName}}, {{employee.jobTitle}}, is employed with {{organization.name}} and receives a base pay of {{compensation.currency}} {{compensation.basePay}} ({{compensation.frequency}}).

{{issuer.name}}
Human Resources, {{organization.name}}`,
  },
  {
    name: 'Experience letter',
    kind: 'experience',
    body: `{{today}}

To whom it may concern,

{{employee.fullName}} worked with {{organization.name}} from {{employee.joinDate}} to {{employee.leaveDate}}, most recently as {{employee.jobTitle}}.

We thank {{employee.firstName}} for their contributions and wish them success.

{{issuer.name}}
Human Resources, {{organization.name}}`,
  },
] as const;

/** Employee relations: grievance / disciplinary cases, letters from templates, and document expiry → compliance. */
export class RelationsHrService {
  constructor(private readonly deps: HrDeps) {}

  // --- Cases ------------------------------------------------------------------------------------
  async listCases(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.cases);
      const self = scope.selfEmployeeId;
      const text = `SELECT c.id, c.case_number AS "caseNumber", c.kind, c.title, c.severity, c.status, c.is_anonymous AS "isAnonymous",
                c.subject_employee_id AS "subjectEmployeeId", ${EMPLOYEE_NAME('s')} AS "subjectName",
                CASE WHEN c.is_anonymous AND NOT (c.reported_by_employee_id = $5) THEN NULL ELSE c.reported_by_employee_id END AS "reporterEmployeeId",
                CASE WHEN c.is_anonymous AND NOT (c.reported_by_employee_id = $5) THEN 'Anonymous' ELSE ${EMPLOYEE_NAME('r')} END AS "reporterName",
                c.assigned_to AS "assignedTo", nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "assigneeName",
                c.action_taken AS "actionTaken", c.created_at AS "createdAt", c.updated_at AS "updatedAt", c.resolved_at AS "resolvedAt",
                (c.reported_by_employee_id = $5) AS "isMine"
           FROM peo_cases c
           LEFT JOIN peo_employees s ON s.id = c.subject_employee_id
           LEFT JOIN peo_employees r ON r.id = c.reported_by_employee_id
           LEFT JOIN core_users u ON u.id = c.assigned_to
          WHERE c.workspace_id = $1 AND ($2::text IS NULL OR c.status = $2)
            AND ($3::boolean OR c.reported_by_employee_id = $5 OR (c.subject_employee_id = $5 AND c.kind = ANY($4::text[])))
          ORDER BY (c.status IN ('resolved','closed')), array_position(ARRAY['critical','high','medium','low'], c.severity), c.created_at DESC
          LIMIT 300`;
      const params = [workspaceId, query.status ?? null, scope.isHr, SUBJECT_VISIBLE_KINDS, self];
      const { rows: items, total } = await pagedQuery(tx, text, params, paging);
      const stats = await statsOver(tx, text, [workspaceId, null, ...params.slice(2)], `count(*) FILTER (WHERE status NOT IN ('resolved','closed'))::int AS open,
                count(*) FILTER (WHERE severity IN ('critical','high') AND status NOT IN ('resolved','closed'))::int AS "criticalHigh",
                count(*) FILTER (WHERE kind = 'grievance')::int AS grievances,
                count(*) FILTER (WHERE "assignedTo" IS NULL AND status NOT IN ('resolved','closed'))::int AS unassigned`);
      return { items, ...pageMeta(paging, total), stats, isHr: scope.isHr };
    });
  }

  async getCase(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.cases);
      const row = await this.caseRow(tx, workspaceId, id);
      const role = this.caseRole(scope, row);
      const notes = await tx.query(
        `SELECT n.id, n.body, n.is_internal AS "isInternal", n.created_at AS "createdAt",
                trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) AS "authorName"
           FROM peo_case_notes n LEFT JOIN core_users u ON u.id = n.author_user_id
          WHERE n.case_id = $1 AND ($2::boolean OR NOT n.is_internal) ORDER BY n.created_at`,
        [id, role === 'hr'],
      );
      const reporterHidden = row.isAnonymous && role !== 'reporter';
      return {
        ...row,
        description: role === 'subject' ? null : row.description,
        reportedByEmployeeId: reporterHidden ? null : row.reportedByEmployeeId,
        reporterName: reporterHidden ? 'Anonymous' : row.reporterName,
        notes,
        role,
      };
    });
  }

  async openCase(actor: Actor, workspaceId: string, input: z.infer<typeof caseBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.cases);
      if (!scope.isHr) {
        requireSelf(scope);
        if (!SELF_SERVICE_KINDS.includes(input.kind)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Employees can raise grievances; HR opens other cases');
      }
      if (input.subjectEmployeeId) {
        await employeeRef(tx, workspaceId, input.subjectEmployeeId);
        if (input.subjectEmployeeId === scope.selfEmployeeId) throw new ValidationError({ subjectEmployeeId: 'A case cannot be about yourself' });
      } else if (!SELF_SERVICE_KINDS.includes(input.kind)) {
        throw new ValidationError({ subjectEmployeeId: 'Choose who this case is about' });
      }
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('peo_cases:' || $1))`, [workspaceId]);
      const [{ n } = { n: 1 }] = await tx.query<{ n: number }>(`SELECT count(*)::int + 1 AS n FROM peo_cases WHERE workspace_id = $1`, [workspaceId]);
      const caseNumber = `CASE-${new Date().getUTCFullYear()}-${String(n).padStart(4, '0')}`;
      const id = newId();
      await tx.query(
        `INSERT INTO peo_cases (id, workspace_id, case_number, kind, subject_employee_id, reported_by_employee_id, title, description, severity, is_anonymous, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          workspaceId,
          caseNumber,
          input.kind,
          input.subjectEmployeeId ?? null,
          scope.selfEmployeeId,
          input.title,
          input.description,
          input.severity,
          input.isAnonymous && !scope.isHr,
          actor.userId,
        ],
      );
      await this.deps.notifier.notifyMany(tx, await this.deps.notifier.hrRecipients(tx, workspaceId, HR_SLUGS.cases), {
        workspaceId,
        kind: 'case.opened',
        title: `${caseNumber} opened`,
        body: `${input.kind.replace('_', ' ')} · ${input.severity}`,
        actionUrl: pageUrl(scope, `cases`),
        metadata: { caseId: id },
        actorId: actor.userId,
      });
      if (input.subjectEmployeeId) {
        await recordAudit(tx, { workspaceId, employeeId: input.subjectEmployeeId, actorUserId: actor.userId, action: 'case.opened', entity: 'case', entityId: id, summary: caseNumber });
      }
      return { id, caseNumber };
    });
  }

  async updateCase(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof casePatch>) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.cases);
      requireHr(scope);
      const row = await this.caseRow(tx, workspaceId, id);
      if (row.subjectEmployeeId && row.subjectEmployeeId === scope.selfEmployeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot manage a case about yourself');
      }
      const closing = (input.status === 'resolved' || input.status === 'closed') && !['resolved', 'closed'].includes(row.status);
      if (closing && !(input.outcome ?? row.outcome)) throw new ValidationError({ outcome: 'Record the outcome before resolving the case' });
      await tx.query(
        `UPDATE peo_cases SET status = coalesce($2, status), severity = coalesce($3, severity),
                assigned_to = CASE WHEN $4::boolean THEN $5::uuid ELSE assigned_to END,
                outcome = CASE WHEN $6::boolean THEN $7 ELSE outcome END,
                action_taken = CASE WHEN $8::boolean THEN $9 ELSE action_taken END,
                resolved_at = CASE WHEN $10::boolean THEN now() ELSE resolved_at END, updated_at = now()
          WHERE id = $1`,
        [
          id,
          input.status ?? null,
          input.severity ?? null,
          input.assignedTo !== undefined,
          input.assignedTo ?? null,
          input.outcome !== undefined,
          input.outcome ?? null,
          input.actionTaken !== undefined,
          input.actionTaken ?? null,
          closing,
        ],
      );
      if (closing) {
        const [reporter] = await tx.query<{ userId: string | null }>(`SELECT user_id AS "userId" FROM peo_employees WHERE id = $1`, [row.reportedByEmployeeId]);
        if (reporter?.userId) {
          await this.deps.notifier.notify(tx, {
            userId: reporter.userId,
            workspaceId,
            kind: 'case.resolved',
            title: `${row.caseNumber} ${input.status}`,
            body: 'HR has closed the case you raised.',
            actionUrl: pageUrl(scope, 'cases'),
            actorId: actor.userId,
          });
        }
        if (row.subjectEmployeeId) {
          await recordAudit(tx, {
            workspaceId,
            employeeId: row.subjectEmployeeId,
            actorUserId: actor.userId,
            action: `case.${input.status}`,
            entity: 'case',
            entityId: id,
            summary: `${row.caseNumber}${input.actionTaken ? ` · ${input.actionTaken.replace('_', ' ')}` : ''}`,
          });
        }
      }
    });
    return this.getCase(actor, workspaceId, id);
  }

  async addCaseNote(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof caseNoteBody>) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.cases);
      const row = await this.caseRow(tx, workspaceId, id);
      const role = this.caseRole(scope, row);
      if (role === 'subject') throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Reply through HR');
      await tx.query(`INSERT INTO peo_case_notes (id, case_id, author_user_id, body, is_internal) VALUES ($1,$2,$3,$4,$5)`, [
        newId(),
        id,
        actor.userId,
        input.body,
        role === 'hr' ? input.isInternal : false,
      ]);
      await tx.query(`UPDATE peo_cases SET updated_at = now() WHERE id = $1`, [id]);
    });
    return this.getCase(actor, workspaceId, id);
  }

  // --- Letters ------------------------------------------------------------------------------------
  async listTemplates(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.letters));
      const items = await tx.query(
        `SELECT t.id, t.name, t.kind, t.body, t.is_active AS "isActive", t.updated_at AS "updatedAt",
                (SELECT count(*)::int FROM peo_letters l WHERE l.template_id = t.id) AS issued
           FROM peo_letter_templates t WHERE t.workspace_id = $1 ORDER BY t.is_active DESC, t.name`,
        [workspaceId],
      );
      return { items, mergeFields: MERGE_FIELDS };
    });
  }

  async saveTemplate(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof letterTemplateBody> | z.infer<typeof letterTemplatePatch>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.letters));
      if (input.body) {
        const unknown = placeholders(input.body).filter((p) => !MERGE_FIELDS.includes(p) && !p.startsWith('extra.'));
        if (unknown.length > 0) throw new ValidationError({ body: `Unknown merge fields: ${unknown.map((u) => `{{${u}}}`).join(', ')}` });
      }
      if (id === null) {
        const body = input as z.infer<typeof letterTemplateBody>;
        const templateId = newId();
        await tx.query(`INSERT INTO peo_letter_templates (id, workspace_id, name, kind, body, created_by) VALUES ($1,$2,$3,$4,$5,$6)`, [
          templateId,
          workspaceId,
          body.name,
          body.kind,
          body.body,
          actor.userId,
        ]);
        return { id: templateId };
      }
      await one(tx, `SELECT id FROM peo_letter_templates WHERE id = $1 AND workspace_id = $2`, [id, workspaceId], 'Letter template', id);
      const patch = input as z.infer<typeof letterTemplatePatch>;
      await tx.query(
        `UPDATE peo_letter_templates SET name = coalesce($2, name), kind = coalesce($3, kind), body = coalesce($4, body),
                is_active = coalesce($5, is_active), updated_at = now() WHERE id = $1`,
        [id, patch.name ?? null, patch.kind ?? null, patch.body ?? null, patch.isActive ?? null],
      );
      return { id };
    });
  }

  async installDefaultTemplates(actor: Actor, workspaceId: string) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.letters));
      let created = 0;
      for (const t of DEFAULT_LETTERS) {
        const exists = await tx.query(`SELECT 1 FROM peo_letter_templates WHERE workspace_id = $1 AND lower(name) = lower($2)`, [workspaceId, t.name]);
        if (exists.length > 0) continue;
        await tx.query(`INSERT INTO peo_letter_templates (id, workspace_id, name, kind, body, created_by) VALUES ($1,$2,$3,$4,$5,$6)`, [
          newId(),
          workspaceId,
          t.name,
          t.kind,
          t.body,
          actor.userId,
        ]);
        created += 1;
      }
      return { created };
    });
  }

  async previewLetter(actor: Actor, workspaceId: string, input: z.infer<typeof issueLetterBody>) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.letters));
      return this.render(tx, workspaceId, actor.userId, input);
    });
  }

  async issueLetter(actor: Actor, workspaceId: string, input: z.infer<typeof issueLetterBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.letters);
      requireHr(scope);
      const rendered = await this.render(tx, workspaceId, actor.userId, input);
      if (rendered.missing.length > 0) throw new ValidationError({ body: `No value for: ${rendered.missing.map((m) => `{{${m}}}`).join(', ')}` });
      const id = newId();
      await tx.query(`INSERT INTO peo_letters (id, workspace_id, employee_id, template_id, title, body, issued_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
        id,
        workspaceId,
        input.employeeId,
        input.templateId,
        rendered.title,
        rendered.body,
        actor.userId,
      ]);
      const employee = await employeeRef(tx, workspaceId, input.employeeId);
      if (employee.userId) {
        await this.deps.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'letter.issued',
          title: 'A letter was issued to you',
          body: rendered.title,
          actionUrl: pageUrl(scope, 'letters'),
          actorId: actor.userId,
        });
      }
      await recordAudit(tx, { workspaceId, employeeId: input.employeeId, actorUserId: actor.userId, action: 'letter.issued', entity: 'letter', entityId: id, summary: rendered.title });
      return { id, title: rendered.title };
    });
  }

  async listLetters(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.letters);
      const employeeId = scope.isHr ? (query.employeeId ?? null) : requireSelf(scope);
      const { rows: items, total } = await pagedQuery(
        tx,
        `SELECT l.id, l.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", l.title, l.body, l.issued_at AS "issuedAt",
                l.revoked_at AS "revokedAt", t.kind, trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) AS "issuedBy"
           FROM peo_letters l JOIN peo_employees e ON e.id = l.employee_id
           LEFT JOIN peo_letter_templates t ON t.id = l.template_id LEFT JOIN core_users u ON u.id = l.issued_by
          WHERE l.workspace_id = $1 AND ($2::uuid IS NULL OR l.employee_id = $2) AND ($3::boolean OR l.revoked_at IS NULL)
          ORDER BY l.issued_at DESC LIMIT 300`,
        [workspaceId, employeeId, scope.isHr],
        paging,
      );
      return { items, ...pageMeta(paging, total), isHr: scope.isHr };
    });
  }

  async revokeLetter(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.letters));
      const row = await one<{ employeeId: string }>(tx, `SELECT employee_id AS "employeeId" FROM peo_letters WHERE id = $1 AND workspace_id = $2`, [id, workspaceId], 'Letter', id);
      await tx.query(`UPDATE peo_letters SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [id]);
      await recordAudit(tx, { workspaceId, employeeId: row.employeeId, actorUserId: actor.userId, action: 'letter.revoked', entity: 'letter', entityId: id });
    });
  }

  // --- Document expiry → compliance ---------------------------------------------------------------
  async scanExpiringDocuments(actor: Actor, workspaceId: string, input: z.infer<typeof expiryScanBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, 'people.compliance-home'));
      return scanExpiring(tx, this.deps, workspaceId, input.withinDays);
    });
  }

  /** Daily pass over every workspace (no actor: system-raised items are owned by the uploader). */
  async scanAllExpiring(withinDays = 30): Promise<number> {
    return this.deps.sql.run(async (tx) => {
      const workspaces = await tx.query<{ id: string }>(
        `SELECT DISTINCT workspace_id AS id FROM peo_documents
          WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= now() + make_interval(days => $1)`,
        [withinDays],
      );
      let created = 0;
      for (const ws of workspaces) created += (await scanExpiring(tx, this.deps, ws.id, withinDays)).created;
      return created;
    });
  }

  // --- internals ------------------------------------------------------------------------------------
  private async caseRow(tx: SqlExecutor, workspaceId: string, id: string) {
    return one<{
      id: string;
      caseNumber: string;
      kind: string;
      title: string;
      description: string | null;
      severity: string;
      status: string;
      isAnonymous: boolean;
      subjectEmployeeId: string | null;
      subjectName: string | null;
      reportedByEmployeeId: string | null;
      reporterName: string | null;
      assignedTo: string | null;
      outcome: string | null;
      actionTaken: string | null;
      createdAt: string;
      resolvedAt: string | null;
    }>(
      tx,
      `SELECT c.id, c.case_number AS "caseNumber", c.kind, c.title, c.description, c.severity, c.status, c.is_anonymous AS "isAnonymous",
              c.subject_employee_id AS "subjectEmployeeId", ${EMPLOYEE_NAME('s')} AS "subjectName",
              c.reported_by_employee_id AS "reportedByEmployeeId", ${EMPLOYEE_NAME('r')} AS "reporterName",
              c.assigned_to AS "assignedTo", c.outcome, c.action_taken AS "actionTaken", c.created_at AS "createdAt", c.resolved_at AS "resolvedAt"
         FROM peo_cases c LEFT JOIN peo_employees s ON s.id = c.subject_employee_id LEFT JOIN peo_employees r ON r.id = c.reported_by_employee_id
        WHERE c.id = $1 AND c.workspace_id = $2`,
      [id, workspaceId],
      'Case',
      id,
    );
  }

  private caseRole(scope: HrScope, row: { kind: string; subjectEmployeeId: string | null; reportedByEmployeeId: string | null }): 'hr' | 'reporter' | 'subject' {
    if (scope.isHr && row.subjectEmployeeId !== scope.selfEmployeeId) return 'hr';
    if (row.reportedByEmployeeId && row.reportedByEmployeeId === scope.selfEmployeeId) return 'reporter';
    if (row.subjectEmployeeId && row.subjectEmployeeId === scope.selfEmployeeId && SUBJECT_VISIBLE_KINDS.includes(row.kind)) return 'subject';
    throw new AuthorizationError('PEOPLE_FORBIDDEN', 'This case is confidential');
  }

  private async render(tx: SqlExecutor, workspaceId: string, issuerUserId: string, input: z.infer<typeof issueLetterBody>) {
    const template = await one<{ name: string; body: string; isActive: boolean }>(
      tx,
      `SELECT name, body, is_active AS "isActive" FROM peo_letter_templates WHERE id = $1 AND workspace_id = $2`,
      [input.templateId, workspaceId],
      'Letter template',
      input.templateId,
    );
    if (!template.isActive) throw new ConflictError('TEMPLATE_INACTIVE', 'This template is archived');
    const [ctx] = await tx.query<Record<string, string | null>>(
      `SELECT e.first_name AS "employee.firstName", e.last_name AS "employee.lastName", ${EMPLOYEE_NAME('e')} AS "employee.fullName",
              coalesce(e.employee_code, '—') AS "employee.code", e.job_title AS "employee.jobTitle", e.email AS "employee.email",
              d.name AS "employee.department", ds.name AS "employee.designation",
              to_char(e.join_date, 'FMDD Mon YYYY') AS "employee.joinDate",
              coalesce(to_char(e.leave_date, 'FMDD Mon YYYY'), 'present') AS "employee.leaveDate",
              to_char(c.base_pay, 'FM999,999,999,990.00') AS "compensation.basePay", c.currency AS "compensation.currency",
              c.pay_frequency AS "compensation.frequency",
              o.name AS "organization.name", w.name AS "workspace.name",
              to_char(current_date, 'FMDD Mon YYYY') AS "today",
              trim(u.first_name || ' ' || u.last_name) AS "issuer.name"
         FROM peo_employees e
         JOIN core_workspaces w ON w.id = e.workspace_id
         JOIN core_organizations o ON o.id = w.organization_id
         LEFT JOIN cfg_options d ON d.id = e.department_id
         LEFT JOIN cfg_options ds ON ds.id = e.designation_id
         LEFT JOIN LATERAL (
           SELECT base_pay, currency, pay_frequency FROM peo_compensation_records
            WHERE employee_id = e.id AND deleted_at IS NULL AND status IN ('active','approved') AND effective_date <= current_date
            ORDER BY effective_date DESC LIMIT 1) c ON true
         LEFT JOIN core_users u ON u.id = $3
        WHERE e.id = $1 AND e.workspace_id = $2 AND e.deleted_at IS NULL`,
      [input.employeeId, workspaceId, issuerUserId],
    );
    if (!ctx) throw new ValidationError({ employeeId: 'Employee not found' });
    const values: Record<string, string | null> = { ...ctx };
    for (const [key, value] of Object.entries(input.extra)) values[`extra.${key}`] = value;
    const missing: string[] = [];
    const body = template.body.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key: string) => {
      const value = values[key];
      if (value === null || value === undefined || value === '') {
        missing.push(key);
        return `[${key}]`;
      }
      return value;
    });
    return { title: input.title ?? `${template.name} — ${ctx['employee.fullName']}`, body, missing: [...new Set(missing)] };
  }
}

const MERGE_FIELDS = [
  'employee.firstName',
  'employee.lastName',
  'employee.fullName',
  'employee.code',
  'employee.jobTitle',
  'employee.email',
  'employee.department',
  'employee.designation',
  'employee.joinDate',
  'employee.leaveDate',
  'compensation.basePay',
  'compensation.currency',
  'compensation.frequency',
  'organization.name',
  'workspace.name',
  'today',
  'issuer.name',
];

function placeholders(body: string): string[] {
  return [...body.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]!);
}

async function scanExpiring(tx: SqlExecutor, deps: HrDeps, workspaceId: string, withinDays: number) {
  const rows = await tx.query<{ id: string; employeeId: string | null; userId: string | null; organizationId: string }>(
    `INSERT INTO peo_compliance_items (id, workspace_id, title, category, due_date, status, owner_id, notes, created_by, source_document_id)
     SELECT gen_random_uuid(), d.workspace_id,
            'Renew ' || d.name || coalesce(' — ' || trim(e.first_name || ' ' || e.last_name), ''),
            'document', d.expires_at::date,
            CASE WHEN d.expires_at < now() THEN 'overdue' ELSE 'pending' END,
            d.employee_id, 'Raised automatically: the document expires on ' || to_char(d.expires_at, 'YYYY-MM-DD') || '.',
            d.created_by, d.id
       FROM peo_documents d LEFT JOIN peo_employees e ON e.id = d.employee_id
      WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.expires_at IS NOT NULL
        AND d.expires_at <= now() + make_interval(days => $2) AND d.status <> 'rejected'
        AND (e.id IS NULL OR e.status NOT IN ('terminated', 'inactive'))
     ON CONFLICT (source_document_id) WHERE source_document_id IS NOT NULL AND deleted_at IS NULL DO NOTHING
     RETURNING id, owner_id AS "employeeId", NULL::uuid AS "userId", NULL::uuid AS "organizationId"`,
    [workspaceId, withinDays],
  );
  for (const row of rows) {
    if (!row.employeeId) continue;
    const [emp] = await tx.query<{ userId: string | null; organizationId: string }>(
      `SELECT user_id AS "userId", organization_id AS "organizationId" FROM peo_employees WHERE id = $1`,
      [row.employeeId],
    );
    if (!emp?.userId) continue;
    await deps.notifier.notify(tx, {
      userId: emp.userId,
      workspaceId,
      kind: 'document.expiring',
      title: 'A document of yours is expiring',
      body: 'Upload a renewed copy so HR can keep your records current.',
      actionUrl: `/org/${emp.organizationId}/w/${workspaceId}/people/documents`,
    });
  }
  return { created: rows.length };
}
