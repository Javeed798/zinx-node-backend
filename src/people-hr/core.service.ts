import type { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { Actor } from '../types/actor.js';
import { peopleEvents } from '../services/people/people-events.js';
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
  requireSee,
  requireSelf,
  type HrDeps,
} from './kit.js';
import type {
  auditQuery,
  bulkBody,
  celebrationsQuery,
  changeRequestBody,
  customFieldBody,
  customFieldPatch,
  ChangeFields,
  listQuery,
  personalBody,
  searchQuery,
} from './schemas.js';

type FieldDef = {
  id: string;
  fieldKey: string;
  label: string;
  fieldType: string;
  options: string[];
  isRequired: boolean;
  helpText: string | null;
  position: number;
  isActive: boolean;
};

const FIELD_SELECT = `id, field_key AS "fieldKey", label, field_type AS "fieldType", options, is_required AS "isRequired",
  help_text AS "helpText", position, is_active AS "isActive"`;

/** camelCase request field → peo_employees column, for change requests and personal details. */
const PERSON_COLUMNS: Record<string, string> = {
  firstName: 'first_name',
  lastName: 'last_name',
  dateOfBirth: 'date_of_birth',
  gender: 'gender',
  maritalStatus: 'marital_status',
  nationality: 'nationality',
  personalEmail: 'personal_email',
  jobTitle: 'job_title',
};

const BULK_COLUMNS: Record<string, string> = {
  managerId: 'manager_id',
  departmentId: 'department_id',
  designationId: 'designation_id',
  employmentType: 'employment_type',
  shiftId: 'shift_id',
  jobTitle: 'job_title',
};

/**
 * Core HR: custom employee fields, personal details, profile change requests (employee proposes,
 * HR approves), bulk updates with preview, celebrations, people search and the audit trail.
 */
export class CoreHrService {
  constructor(private readonly deps: HrDeps) {}

  // --- Custom fields -------------------------------------------------------------------------
  async listFields(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.customFields);
      return { items: await this.fields(tx, workspaceId, false) };
    });
  }

  async createField(actor: Actor, workspaceId: string, input: z.infer<typeof customFieldBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.customFields));
      if (input.fieldType === 'select' && input.options.length === 0) throw new ValidationError({ options: 'Add at least one option' });
      const taken = await tx.query(`SELECT 1 FROM peo_custom_field_defs WHERE workspace_id = $1 AND field_key = $2`, [workspaceId, input.fieldKey]);
      if (taken.length > 0) throw new ConflictError('FIELD_KEY_TAKEN', 'A field with that key already exists');
      const id = newId();
      await tx.query(
        `INSERT INTO peo_custom_field_defs (id, workspace_id, field_key, label, field_type, options, is_required, help_text, position, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, workspaceId, input.fieldKey, input.label, input.fieldType, JSON.stringify(input.options), input.isRequired, input.helpText ?? null, input.position, actor.userId],
      );
      return this.field(tx, workspaceId, id);
    });
  }

  async updateField(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof customFieldPatch>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.customFields));
      await this.field(tx, workspaceId, id);
      await tx.query(
        `UPDATE peo_custom_field_defs SET
           label = coalesce($3, label), field_type = coalesce($4, field_type), options = coalesce($5::jsonb, options),
           is_required = coalesce($6, is_required), help_text = CASE WHEN $7::boolean THEN $8 ELSE help_text END,
           position = coalesce($9, position), is_active = coalesce($10, is_active), updated_at = now()
         WHERE id = $1 AND workspace_id = $2`,
        [
          id,
          workspaceId,
          input.label ?? null,
          input.fieldType ?? null,
          input.options ? JSON.stringify(input.options) : null,
          input.isRequired ?? null,
          input.helpText !== undefined,
          input.helpText ?? null,
          input.position ?? null,
          input.isActive ?? null,
        ],
      );
      return this.field(tx, workspaceId, id);
    });
  }

  async getValues(actor: Actor, workspaceId: string, employeeId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.customFields);
      requireSee(scope, employeeId);
      await employeeRef(tx, workspaceId, employeeId);
      const [row] = await tx.query<{ values: Record<string, unknown> }>(`SELECT custom_fields AS values FROM peo_employees WHERE id = $1`, [employeeId]);
      return { fields: await this.fields(tx, workspaceId, true), values: row?.values ?? {}, canEdit: scope.isHr };
    });
  }

  async setValues(actor: Actor, workspaceId: string, employeeId: string, values: Record<string, unknown>) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.customFields));
      await employeeRef(tx, workspaceId, employeeId);
      const defs = await this.fields(tx, workspaceId, true);
      const [current] = await tx.query<{ values: Record<string, unknown> }>(`SELECT custom_fields AS values FROM peo_employees WHERE id = $1`, [employeeId]);
      const next: Record<string, unknown> = { ...(current?.values ?? {}) };
      const errors: Record<string, string> = {};
      for (const def of defs) {
        if (!(def.fieldKey in values)) continue;
        const coerced = coerceField(def, values[def.fieldKey]);
        if (coerced.error) errors[def.fieldKey] = coerced.error;
        else if (coerced.value === null) delete next[def.fieldKey];
        else next[def.fieldKey] = coerced.value;
      }
      for (const def of defs) {
        if (def.isRequired && (next[def.fieldKey] === undefined || next[def.fieldKey] === '')) errors[def.fieldKey] ??= `${def.label} is required`;
      }
      if (Object.keys(errors).length > 0) throw new ValidationError(errors);
      await tx.query(`UPDATE peo_employees SET custom_fields = $2, updated_at = now() WHERE id = $1`, [employeeId, JSON.stringify(next)]);
      await recordAudit(tx, {
        workspaceId,
        employeeId,
        actorUserId: actor.userId,
        action: 'custom_fields.updated',
        entity: 'employee',
        entityId: employeeId,
        summary: 'Custom fields updated',
        changes: diff(current?.values ?? {}, next),
      });
    });
    return this.getValues(actor, workspaceId, employeeId);
  }

  // --- Personal details --------------------------------------------------------------------------
  async getPersonal(actor: Actor, workspaceId: string, employeeId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.changeRequests);
      if (!scope.isHr && scope.selfEmployeeId !== employeeId) requireHr(scope, 'Personal details are visible to HR and the employee');
      return one<Record<string, unknown>>(
        tx,
        `SELECT id, first_name AS "firstName", last_name AS "lastName", to_char(date_of_birth, 'YYYY-MM-DD') AS "dateOfBirth",
                gender, marital_status AS "maritalStatus", nationality, personal_email AS "personalEmail", job_title AS "jobTitle"
           FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [employeeId, workspaceId],
        'Employee',
        employeeId,
      );
    });
  }

  async setPersonal(actor: Actor, workspaceId: string, employeeId: string, input: z.infer<typeof personalBody>) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.changeRequests));
      await employeeRef(tx, workspaceId, employeeId);
      await this.applyPersonFields(tx, workspaceId, employeeId, input as Record<string, unknown>, actor.userId, 'personal.updated');
    });
    return this.getPersonal(actor, workspaceId, employeeId);
  }

  // --- Profile change requests ---------------------------------------------------------------------
  async listChangeRequests(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.changeRequests);
      const mine = !scope.isHr;
      const rows = await tx.query(
        `SELECT r.id, r.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", r.changes, r.reason, r.status,
                r.review_note AS "reviewNote", r.created_at AS "createdAt", r.reviewed_at AS "reviewedAt"
           FROM peo_profile_change_requests r JOIN peo_employees e ON e.id = r.employee_id
          WHERE r.workspace_id = $1 AND ($2::uuid IS NULL OR r.employee_id = $2) AND ($3::text IS NULL OR r.status = $3)
          ORDER BY (r.status = 'pending') DESC, r.created_at DESC LIMIT $4`,
        [workspaceId, mine ? (scope.selfEmployeeId ?? '00000000-0000-0000-0000-000000000000') : (query.employeeId ?? null), query.status ?? null, query.limit ?? 200],
      );
      return { items: rows, isHr: scope.isHr };
    });
  }

  async requestChange(actor: Actor, workspaceId: string, input: z.infer<typeof changeRequestBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.changeRequests);
      const employeeId = requireSelf(scope);
      const open = await tx.query(`SELECT 1 FROM peo_profile_change_requests WHERE employee_id = $1 AND status = 'pending'`, [employeeId]);
      if (open.length > 0) throw new ConflictError('CHANGE_REQUEST_OPEN', 'You already have a change request waiting for HR');
      const current = await this.personRow(tx, employeeId);
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const [key, to] of Object.entries(input.changes as ChangeFields)) {
        if (to === undefined) continue;
        if (String(current[key] ?? '') !== String(to)) changes[key] = { from: current[key] ?? null, to };
      }
      if (Object.keys(changes).length === 0) throw new ValidationError({ changes: 'Nothing differs from your current details' });
      const id = newId();
      await tx.query(
        `INSERT INTO peo_profile_change_requests (id, workspace_id, employee_id, changes, reason, requested_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, workspaceId, employeeId, JSON.stringify(changes), input.reason ?? null, actor.userId],
      );
      await this.deps.notifier.notifyMany(tx, await this.deps.notifier.hrRecipients(tx, workspaceId, HR_SLUGS.changeRequests), {
        workspaceId,
        kind: 'profile.change_requested',
        title: 'Profile change waiting for review',
        body: `${Object.keys(changes).length} field(s) to review`,
        actionUrl: pageUrl(scope, 'change-requests'),
        actorId: actor.userId,
      });
      return { id, status: 'pending', changes };
    });
  }

  async approveChange(actor: Actor, workspaceId: string, id: string, note: string | null | undefined) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.changeRequests);
      requireHr(scope);
      const request = await this.pendingChange(tx, workspaceId, id);
      if (request.employeeId === scope.selfEmployeeId) throw new ConflictError('SELF_APPROVAL', 'Someone else in HR must approve your own change');
      const values = Object.fromEntries(Object.entries(request.changes).map(([key, change]) => [key, change.to]));
      await this.applyPersonFields(tx, workspaceId, request.employeeId, values, actor.userId, 'profile_change.approved');
      await tx.query(
        `UPDATE peo_profile_change_requests SET status = 'approved', reviewed_by = $2, reviewed_at = now(), review_note = $3, updated_at = now() WHERE id = $1`,
        [id, actor.userId, note ?? null],
      );
      await this.notifyEmployee(tx, scope, request.employeeId, 'Profile change approved', 'Your profile has been updated.', actor.userId);
      return { id, status: 'approved' };
    });
  }

  async rejectChange(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.changeRequests);
      requireHr(scope);
      const request = await this.pendingChange(tx, workspaceId, id);
      await tx.query(
        `UPDATE peo_profile_change_requests SET status = 'rejected', reviewed_by = $2, reviewed_at = now(), review_note = $3, updated_at = now() WHERE id = $1`,
        [id, actor.userId, reason],
      );
      await this.notifyEmployee(tx, scope, request.employeeId, 'Profile change declined', reason, actor.userId);
      return { id, status: 'rejected' };
    });
  }

  async cancelChange(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.changeRequests);
      const request = await this.pendingChange(tx, workspaceId, id);
      if (request.employeeId !== scope.selfEmployeeId) throw new ValidationError({ id: 'Only the requester can withdraw this request' });
      await tx.query(`UPDATE peo_profile_change_requests SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      return { id, status: 'cancelled' };
    });
  }

  // --- Bulk updates -------------------------------------------------------------------------------
  async bulkUpdate(actor: Actor, workspaceId: string, input: z.infer<typeof bulkBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.bulk);
      requireHr(scope);
      const ids = [...new Set(input.employeeIds)];
      const changes = input.changes as Record<string, unknown>;
      await this.assertBulkRefs(tx, scope.organizationId, workspaceId, ids, changes);

      const current = await tx.query<Record<string, unknown> & { id: string; name: string }>(
        `SELECT e.id, ${EMPLOYEE_NAME('e')} AS name, e.manager_id AS "managerId", e.department_id AS "departmentId",
                e.designation_id AS "designationId", e.employment_type AS "employmentType", e.shift_id AS "shiftId", e.job_title AS "jobTitle"
           FROM peo_employees e WHERE e.workspace_id = $1 AND e.id = ANY($2::uuid[]) AND e.deleted_at IS NULL`,
        [workspaceId, ids],
      );
      if (current.length !== ids.length) throw new ValidationError({ employeeIds: 'Some employees were not found in this workspace' });

      const preview = current.map((row) => {
        const fields: Record<string, { from: unknown; to: unknown }> = {};
        for (const [key, to] of Object.entries(changes)) {
          if (to === undefined) continue;
          if ((row[key] ?? null) !== (to ?? null)) fields[key] = { from: row[key] ?? null, to: to ?? null };
        }
        return { employeeId: row.id, employeeName: row.name, changes: fields, willChange: Object.keys(fields).length > 0 };
      });
      const affected = preview.filter((p) => p.willChange);
      if (input.dryRun) return { dryRun: true, total: ids.length, willChange: affected.length, preview };

      for (const item of affected) {
        const sets: string[] = [];
        const params: unknown[] = [item.employeeId];
        for (const [key, change] of Object.entries(item.changes)) {
          params.push(change.to);
          sets.push(`${BULK_COLUMNS[key]} = $${params.length}`);
        }
        await tx.query(`UPDATE peo_employees SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
        await peopleEvents.emit(tx, { type: 'employee.updated', workspaceId, employeeId: item.employeeId, actorUserId: actor.userId, changes: item.changes });
      }
      const bulkId = newId();
      await tx.query(
        `INSERT INTO peo_bulk_actions (id, workspace_id, actor_user_id, changes, employee_ids, applied_count, note) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [bulkId, workspaceId, actor.userId, JSON.stringify(changes), ids, affected.length, input.note ?? null],
      );
      return { dryRun: false, id: bulkId, total: ids.length, applied: affected.length, preview };
    });
  }

  async bulkHistory(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.bulk));
      const items = await tx.query(
        `SELECT b.id, b.changes, cardinality(b.employee_ids) AS "selected", b.applied_count AS "applied", b.note, b.created_at AS "createdAt",
                trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) AS "actorName"
           FROM peo_bulk_actions b LEFT JOIN core_users u ON u.id = b.actor_user_id
          WHERE b.workspace_id = $1 ORDER BY b.created_at DESC LIMIT 50`,
        [workspaceId],
      );
      return { items };
    });
  }

  // --- Celebrations ---------------------------------------------------------------------------------
  async celebrations(actor: Actor, workspaceId: string, query: z.infer<typeof celebrationsQuery>) {
    return this.deps.sql.read(async (tx) => {
      await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.celebrations);
      const rows = await tx.query<{
        kind: string;
        employeeId: string;
        employeeName: string;
        avatarUrl: string | null;
        jobTitle: string | null;
        on: string;
        daysAway: number;
        years: number | null;
      }>(
        `WITH people AS (
           SELECT e.id, ${EMPLOYEE_NAME('e')} AS name, e.avatar_url, e.job_title, e.date_of_birth, e.join_date
             FROM peo_employees e
            WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active', 'on_leave', 'pending')
         ), upcoming AS (
           SELECT 'birthday' AS kind, p.*, next_occurrence(p.date_of_birth) AS on_date, NULL::int AS years FROM people p WHERE p.date_of_birth IS NOT NULL
           UNION ALL
           SELECT 'anniversary', p.*, next_occurrence(p.join_date),
                  (extract(year FROM next_occurrence(p.join_date)) - extract(year FROM p.join_date))::int
             FROM people p WHERE p.join_date < current_date
           UNION ALL
           SELECT 'new_joiner', p.*, p.join_date, NULL FROM people p
            WHERE p.join_date BETWEEN current_date - 14 AND current_date + $2::int
         )
         SELECT kind, id AS "employeeId", name AS "employeeName", avatar_url AS "avatarUrl", job_title AS "jobTitle",
                to_char(on_date, 'YYYY-MM-DD') AS "on", (on_date - current_date)::int AS "daysAway", years
           FROM upcoming
          WHERE (kind = 'new_joiner') OR (on_date BETWEEN current_date AND current_date + $2::int AND (kind <> 'anniversary' OR years >= 1))
          ORDER BY on_date, name`.replace(/next_occurrence\(([^)]+)\)/g, (_m, col: string) => nextOccurrence(col)),
        [workspaceId, query.days],
      );
      const today = rows.filter((r) => r.daysAway === 0 && r.kind !== 'new_joiner');
      return {
        days: query.days,
        today,
        birthdays: rows.filter((r) => r.kind === 'birthday'),
        anniversaries: rows.filter((r) => r.kind === 'anniversary'),
        newJoiners: rows.filter((r) => r.kind === 'new_joiner'),
      };
    });
  }

  // --- People search -------------------------------------------------------------------------------
  async search(actor: Actor, workspaceId: string, query: z.infer<typeof searchQuery>) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.search);
      const like = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const items = await tx.query(
        `WITH hits AS (
           SELECT e.id, 'name' AS via, NULL::text AS detail, 1 AS rank FROM peo_employees e
            WHERE e.workspace_id = $1 AND (${EMPLOYEE_NAME('e')} ILIKE $2 OR e.email ILIKE $2 OR coalesce(e.employee_code, '') ILIKE $2)
           UNION ALL
           SELECT e.id, 'title', e.job_title, 2 FROM peo_employees e WHERE e.workspace_id = $1 AND e.job_title ILIKE $2
           UNION ALL
           SELECT e.id, 'department', o.name, 3 FROM peo_employees e JOIN cfg_options o ON o.id = e.department_id
            WHERE e.workspace_id = $1 AND o.name ILIKE $2
           UNION ALL
           SELECT e.id, 'designation', o.name, 3 FROM peo_employees e JOIN cfg_options o ON o.id = e.designation_id
            WHERE e.workspace_id = $1 AND o.name ILIKE $2
           UNION ALL
           SELECT es.employee_id, 'skill', s.name || ' · level ' || es.level, 4
             FROM peo_employee_skills es JOIN peo_skills s ON s.id = es.skill_id
            WHERE es.workspace_id = $1 AND s.name ILIKE $2
           UNION ALL
           SELECT e.id, 'skill', sk, 4 FROM peo_employees e, unnest(e.skills) sk WHERE e.workspace_id = $1 AND sk ILIKE $2
           UNION ALL
           SELECT e.id, 'team', t.name, 5 FROM wrk_teams t JOIN wrk_team_members m ON m.team_id = t.id
             JOIN peo_employees e ON e.user_id = m.user_id AND e.workspace_id = t.workspace_id
            WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.name ILIKE $2
           UNION ALL
           SELECT e.id, 'project', p.name, 6 FROM prj_projects p JOIN prj_members m ON m.project_id = p.id
             JOIN peo_employees e ON e.user_id = m.user_id AND e.workspace_id = p.workspace_id
            WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND (p.name ILIKE $2 OR p.code ILIKE $2)
         ), best AS (
           SELECT DISTINCT ON (id) id, via, detail, rank FROM hits ORDER BY id, rank
         )
         SELECT e.id, ${EMPLOYEE_NAME('e')} AS name, e.email, e.job_title AS "jobTitle", e.status, e.avatar_url AS "avatarUrl",
                d.name AS department, b.via AS "matchedOn", b.detail AS "matchDetail"
           FROM best b JOIN peo_employees e ON e.id = b.id AND e.deleted_at IS NULL
           LEFT JOIN cfg_options d ON d.id = e.department_id
          WHERE ($3::boolean OR e.status <> 'terminated')
          ORDER BY b.rank, name
          LIMIT $4`,
        [workspaceId, like, scope.isHr, query.limit],
      );
      return { q: query.q, items };
    });
  }

  // --- Audit trail ------------------------------------------------------------------------------------
  async audit(actor: Actor, workspaceId: string, employeeId: string | null, query: z.infer<typeof auditQuery>) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.audit), 'The audit trail is limited to HR');
      const items = await tx.query(
        `SELECT a.id, a.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", a.action, a.entity, a.entity_id AS "entityId",
                a.summary, a.changes, a.created_at AS "createdAt",
                nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "actorName"
           FROM peo_audit_events a
           LEFT JOIN peo_employees e ON e.id = a.employee_id
           LEFT JOIN core_users u ON u.id = a.actor_user_id
          WHERE a.workspace_id = $1 AND ($2::uuid IS NULL OR a.employee_id = $2) AND ($3::text IS NULL OR a.entity = $3)
          ORDER BY a.created_at DESC LIMIT $4`,
        [workspaceId, employeeId, query.entity ?? null, query.limit],
      );
      return { items };
    });
  }

  // --- internals ----------------------------------------------------------------------------------------
  private async fields(tx: SqlExecutor, workspaceId: string, activeOnly: boolean): Promise<FieldDef[]> {
    return tx.query<FieldDef>(
      `SELECT ${FIELD_SELECT} FROM peo_custom_field_defs WHERE workspace_id = $1 AND ($2::boolean = false OR is_active) ORDER BY position, label`,
      [workspaceId, activeOnly],
    );
  }

  private async field(tx: SqlExecutor, workspaceId: string, id: string): Promise<FieldDef> {
    return one<FieldDef>(tx, `SELECT ${FIELD_SELECT} FROM peo_custom_field_defs WHERE id = $1 AND workspace_id = $2`, [id, workspaceId], 'Custom field', id);
  }

  private async personRow(tx: SqlExecutor, employeeId: string): Promise<Record<string, unknown>> {
    const [row] = await tx.query<Record<string, unknown>>(
      `SELECT first_name AS "firstName", last_name AS "lastName", to_char(date_of_birth, 'YYYY-MM-DD') AS "dateOfBirth", gender,
              marital_status AS "maritalStatus", nationality, personal_email AS "personalEmail", job_title AS "jobTitle"
         FROM peo_employees WHERE id = $1`,
      [employeeId],
    );
    return row ?? {};
  }

  private async applyPersonFields(
    tx: SqlExecutor,
    workspaceId: string,
    employeeId: string,
    values: Record<string, unknown>,
    actorUserId: string,
    action: string,
  ): Promise<void> {
    const before = await this.personRow(tx, employeeId);
    const sets: string[] = [];
    const params: unknown[] = [employeeId];
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [key, value] of Object.entries(values)) {
      const column = PERSON_COLUMNS[key];
      if (!column || value === undefined) continue;
      params.push(value);
      sets.push(`${column} = $${params.length}`);
      if (String(before[key] ?? '') !== String(value ?? '')) changes[key] = { from: before[key] ?? null, to: value };
    }
    if (sets.length === 0) return;
    await tx.query(`UPDATE peo_employees SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
    if (Object.keys(changes).length > 0) {
      await recordAudit(tx, { workspaceId, employeeId, actorUserId, action, entity: 'employee', entityId: employeeId, summary: 'Personal details updated', changes });
    }
  }

  private async pendingChange(tx: SqlExecutor, workspaceId: string, id: string) {
    const row = await one<{ employeeId: string; status: string; changes: Record<string, { from: unknown; to: unknown }> }>(
      tx,
      `SELECT employee_id AS "employeeId", status, changes FROM peo_profile_change_requests WHERE id = $1 AND workspace_id = $2`,
      [id, workspaceId],
      'Change request',
      id,
    );
    if (row.status !== 'pending') throw new ConflictError('CHANGE_REQUEST_CLOSED', `This request is already ${row.status}`);
    return row;
  }

  private async notifyEmployee(
    tx: SqlExecutor,
    scope: { organizationId: string; workspaceId: string },
    employeeId: string,
    title: string,
    body: string,
    actorId: string,
  ): Promise<void> {
    const employee = await employeeRef(tx, scope.workspaceId, employeeId);
    if (!employee.userId) return;
    await this.deps.notifier.notify(tx, {
      userId: employee.userId,
      workspaceId: scope.workspaceId,
      kind: 'profile.change_reviewed',
      title,
      body,
      actionUrl: `/org/${scope.organizationId}/w/${scope.workspaceId}/people/me`,
      actorId,
    });
  }

  private async assertBulkRefs(
    tx: SqlExecutor,
    organizationId: string,
    workspaceId: string,
    ids: string[],
    changes: Record<string, unknown>,
  ): Promise<void> {
    const option = async (kind: string, id: unknown, field: string) => {
      if (typeof id !== 'string') return;
      const ok = await tx.query(
        `SELECT 1 FROM cfg_options WHERE id = $1 AND kind = $2 AND deleted_at IS NULL AND (organization_id IS NULL OR organization_id = $3)`,
        [id, kind, organizationId],
      );
      if (ok.length === 0) throw new ValidationError({ [field]: `Unknown ${kind}` });
    };
    await option('department', changes.departmentId, 'departmentId');
    await option('designation', changes.designationId, 'designationId');
    if (typeof changes.shiftId === 'string') {
      const ok = await tx.query(`SELECT 1 FROM peo_shifts WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [changes.shiftId, workspaceId]);
      if (ok.length === 0) throw new ValidationError({ shiftId: 'Unknown shift' });
    }
    if (typeof changes.managerId === 'string') {
      await employeeRef(tx, workspaceId, changes.managerId);
      if (ids.includes(changes.managerId)) throw new ValidationError({ managerId: 'The new manager is one of the selected people' });
      const chain = await tx.query<{ id: string }>(
        `WITH RECURSIVE up AS (
           SELECT id, manager_id, 1 AS depth FROM peo_employees WHERE id = $1
           UNION ALL
           SELECT e.id, e.manager_id, up.depth + 1 FROM peo_employees e JOIN up ON e.id = up.manager_id WHERE up.depth < 50
         ) SELECT id FROM up WHERE id = ANY($2::uuid[])`,
        [changes.managerId, ids],
      );
      if (chain.length > 0) throw new ConflictError('MANAGER_LOOP', 'The new manager reports (directly or indirectly) to someone selected');
    }
  }
}

/** Next anniversary of a date column on or after today (Feb 29 falls back to Feb 28). */
function nextOccurrence(column: string): string {
  const thisYear = `make_date(extract(year FROM current_date)::int, extract(month FROM ${column})::int,
    least(extract(day FROM ${column})::int, extract(day FROM (date_trunc('month', make_date(extract(year FROM current_date)::int, extract(month FROM ${column})::int, 1)) + interval '1 month - 1 day'))::int))`;
  const nextYear = `make_date(extract(year FROM current_date)::int + 1, extract(month FROM ${column})::int,
    least(extract(day FROM ${column})::int, extract(day FROM (date_trunc('month', make_date(extract(year FROM current_date)::int + 1, extract(month FROM ${column})::int, 1)) + interval '1 month - 1 day'))::int))`;
  return `(CASE WHEN ${thisYear} >= current_date THEN ${thisYear} ELSE ${nextYear} END)`;
}

function coerceField(def: FieldDef, raw: unknown): { value: unknown; error?: string } {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  switch (def.fieldType) {
    case 'number': {
      const n = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(n) ? { value: n } : { value: null, error: `${def.label} must be a number` };
    }
    case 'boolean':
      return typeof raw === 'boolean' ? { value: raw } : { value: null, error: `${def.label} must be yes or no` };
    case 'date':
      return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? { value: raw } : { value: null, error: `${def.label} must be a date` };
    case 'select':
      return typeof raw === 'string' && def.options.includes(raw) ? { value: raw } : { value: null, error: `${def.label} must be one of the options` };
    case 'url':
      return typeof raw === 'string' && /^https?:\/\/\S+$/.test(raw) && raw.length <= 2000
        ? { value: raw }
        : { value: null, error: `${def.label} must be a link starting with http(s)://` };
    default:
      return typeof raw === 'string' && raw.length <= (def.fieldType === 'textarea' ? 5000 : 500)
        ? { value: raw.trim() }
        : { value: null, error: `${def.label} is too long` };
  }
}

function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) out[key] = { from: before[key] ?? null, to: after[key] ?? null };
  }
  return out;
}
