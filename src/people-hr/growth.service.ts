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
  requireHr,
  requireSee,
  requireSelf,
  visibleIds,
  type HrDeps,
  type HrScope,
} from './kit.js';
import type {
  candidateBody,
  employeeSkillBody,
  listQuery,
  matrixQuery,
  oneOnOneBody,
  oneOnOnePatch,
  recognitionBody,
  requirementBody,
  ruleBody,
  rulePatch,
  skillBody,
  successionBody,
  successionPatch,
} from './schemas.js';

type Rule = {
  id: string;
  workspaceId: string;
  name: string;
  targetKind: 'policy' | 'course';
  targetId: string;
  audience: string;
  audienceValue: string | null;
  dueDays: number;
  onHire: boolean;
  isActive: boolean;
};

const RULE_SELECT = `r.id, r.workspace_id AS "workspaceId", r.name, r.target_kind AS "targetKind", r.target_id AS "targetId", r.audience,
  r.audience_value AS "audienceValue", r.due_days AS "dueDays", r.on_hire AS "onHire", r.is_active AS "isActive"`;

/** Growth: 1:1s, recognition, skills matrix, succession planning, and auto-assigned policies / courses. */
export class GrowthHrService {
  constructor(private readonly deps: HrDeps) {}

  // --- 1:1s ---------------------------------------------------------------------------------------
  async listOneOnOnes(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.oneOnOnes);
      const self = scope.selfEmployeeId;
      const text = `SELECT o.id, o.manager_employee_id AS "managerEmployeeId", ${EMPLOYEE_NAME('m')} AS "managerName",
                o.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", o.scheduled_for AS "scheduledFor", o.status,
                o.agenda, o.shared_notes AS "sharedNotes", o.manager_notes AS "managerNotes", o.action_items AS "actionItems", o.mood,
                o.completed_at AS "completedAt"
           FROM peo_one_on_ones o JOIN peo_employees m ON m.id = o.manager_employee_id JOIN peo_employees e ON e.id = o.employee_id
          WHERE o.workspace_id = $1 AND ($2::text IS NULL OR o.status = $2) AND ($3::uuid IS NULL OR o.employee_id = $3)
            AND ($4::boolean OR o.manager_employee_id = $5 OR o.employee_id = $5)
          ORDER BY (o.status = 'scheduled') DESC, o.scheduled_for DESC LIMIT 300`;
      const params = [workspaceId, query.status ?? null, query.employeeId ?? null, scope.isHr, self];
      const { rows, total } = await pagedQuery<Record<string, unknown> & { managerEmployeeId: string; managerNotes: string | null }>(tx, text, params, paging);
      // Private notes are the manager's alone.
      const items = rows.map((row) => (row.managerEmployeeId === self ? row : { ...row, managerNotes: null }));
      const stats = await statsOver(tx, text, [workspaceId, null, ...params.slice(2)], `count(*) FILTER (WHERE status = 'scheduled' AND "managerEmployeeId" = $5)::int AS upcoming,
                count(*) FILTER (WHERE status = 'completed')::int AS completed`);
      return { items, ...pageMeta(paging, total), stats, reports: await this.reports(tx, workspaceId, self), isHr: scope.isHr };
    });
  }

  async scheduleOneOnOne(actor: Actor, workspaceId: string, input: z.infer<typeof oneOnOneBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.oneOnOnes);
      const managerId = requireSelf(scope);
      const employee = await employeeRef(tx, workspaceId, input.employeeId);
      if (employee.managerId !== managerId && !scope.isHr) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can schedule 1:1s with your direct reports');
      if (input.employeeId === managerId) throw new ValidationError({ employeeId: 'Pick someone other than yourself' });
      const id = newId();
      await tx.query(
        `INSERT INTO peo_one_on_ones (id, workspace_id, manager_employee_id, employee_id, scheduled_for, agenda, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, workspaceId, managerId, input.employeeId, input.scheduledFor, input.agenda ?? null, actor.userId],
      );
      if (employee.userId) {
        await this.deps.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'one_on_one.scheduled',
          title: '1:1 scheduled',
          body: `A 1:1 is scheduled for ${new Date(input.scheduledFor).toUTCString()}. Add your topics to the agenda.`,
          actionUrl: pageUrl(scope, 'one-on-ones'),
          actorId: actor.userId,
        });
      }
      return { id };
    });
  }

  async updateOneOnOne(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof oneOnOnePatch>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.oneOnOnes);
      const row = await one<{ managerEmployeeId: string; employeeId: string; status: string }>(
        tx,
        `SELECT manager_employee_id AS "managerEmployeeId", employee_id AS "employeeId", status FROM peo_one_on_ones WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
        '1:1',
        id,
      );
      const isManager = scope.selfEmployeeId === row.managerEmployeeId;
      const isEmployee = scope.selfEmployeeId === row.employeeId;
      if (!isManager && !isEmployee) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the two people in this 1:1 can edit it');
      if (!isManager && (input.managerNotes !== undefined || input.status !== undefined || input.scheduledFor !== undefined || input.mood !== undefined)) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the manager can reschedule, close or keep private notes');
      }
      await tx.query(
        `UPDATE peo_one_on_ones SET
           scheduled_for = coalesce($2, scheduled_for),
           agenda = CASE WHEN $3::boolean THEN $4 ELSE agenda END,
           shared_notes = CASE WHEN $5::boolean THEN $6 ELSE shared_notes END,
           manager_notes = CASE WHEN $7::boolean THEN $8 ELSE manager_notes END,
           action_items = coalesce($9::jsonb, action_items),
           mood = CASE WHEN $10::boolean THEN $11::smallint ELSE mood END,
           status = coalesce($12, status),
           completed_at = CASE WHEN $12 = 'completed' THEN now() ELSE completed_at END,
           updated_at = now()
         WHERE id = $1`,
        [
          id,
          input.scheduledFor ?? null,
          input.agenda !== undefined,
          input.agenda ?? null,
          input.sharedNotes !== undefined,
          input.sharedNotes ?? null,
          input.managerNotes !== undefined,
          input.managerNotes ?? null,
          input.actionItems ? JSON.stringify(input.actionItems) : null,
          input.mood !== undefined,
          input.mood ?? null,
          input.status ?? null,
        ],
      );
      return { id };
    });
  }

  // --- Recognition --------------------------------------------------------------------------------
  async recognitionFeed(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.recognition);
      const items = await tx.query(
        `SELECT r.id, r.badge, r.message, r.created_at AS "createdAt",
                r.from_employee_id AS "fromEmployeeId", ${EMPLOYEE_NAME('f')} AS "fromName", f.avatar_url AS "fromAvatar",
                r.to_employee_id AS "toEmployeeId", ${EMPLOYEE_NAME('t')} AS "toName", t.avatar_url AS "toAvatar",
                (SELECT count(*)::int FROM peo_recognition_cheers c WHERE c.recognition_id = r.id) AS cheers,
                EXISTS (SELECT 1 FROM peo_recognition_cheers c WHERE c.recognition_id = r.id AND c.employee_id = $3) AS "cheered"
           FROM peo_recognitions r JOIN peo_employees f ON f.id = r.from_employee_id JOIN peo_employees t ON t.id = r.to_employee_id
          WHERE r.workspace_id = $1 AND r.deleted_at IS NULL AND ($2::uuid IS NULL OR r.to_employee_id = $2 OR r.from_employee_id = $2)
          ORDER BY r.created_at DESC LIMIT $4`,
        [workspaceId, query.employeeId ?? null, scope.selfEmployeeId, query.limit ?? 100],
      );
      const leaders = await tx.query(
        `SELECT r.to_employee_id AS "employeeId", ${EMPLOYEE_NAME('t')} AS "employeeName", count(*)::int AS received,
                array_agg(DISTINCT r.badge) AS badges
           FROM peo_recognitions r JOIN peo_employees t ON t.id = r.to_employee_id
          WHERE r.workspace_id = $1 AND r.deleted_at IS NULL AND r.created_at > now() - interval '90 days'
          GROUP BY r.to_employee_id, t.first_name, t.last_name ORDER BY received DESC LIMIT 10`,
        [workspaceId],
      );
      return { items, leaders, canModerate: scope.isHr };
    });
  }

  async recognize(actor: Actor, workspaceId: string, input: z.infer<typeof recognitionBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.recognition);
      const from = requireSelf(scope);
      if (from === input.toEmployeeId) throw new ValidationError({ toEmployeeId: 'Recognise someone else' });
      const to = await employeeRef(tx, workspaceId, input.toEmployeeId);
      const id = newId();
      await tx.query(`INSERT INTO peo_recognitions (id, workspace_id, from_employee_id, to_employee_id, badge, message) VALUES ($1,$2,$3,$4,$5,$6)`, [
        id,
        workspaceId,
        from,
        input.toEmployeeId,
        input.badge,
        input.message,
      ]);
      const recipients = [to.userId];
      if (to.managerId) recipients.push((await employeeRef(tx, workspaceId, to.managerId)).userId);
      await this.deps.notifier.notifyMany(tx, recipients.filter((u): u is string => !!u), {
        workspaceId,
        kind: 'recognition.received',
        title: `${to.name} was recognised`,
        body: input.message.slice(0, 200),
        actionUrl: pageUrl(scope, 'recognition'),
        actorId: actor.userId,
      });
      return { id };
    });
  }

  async toggleCheer(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.recognition);
      const self = requireSelf(scope);
      await one(tx, `SELECT id FROM peo_recognitions WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId], 'Recognition', id);
      const removed = await tx.query(`DELETE FROM peo_recognition_cheers WHERE recognition_id = $1 AND employee_id = $2 RETURNING 1`, [id, self]);
      if (removed.length === 0) await tx.query(`INSERT INTO peo_recognition_cheers (recognition_id, employee_id) VALUES ($1, $2)`, [id, self]);
      return { id, cheered: removed.length === 0 };
    });
  }

  async removeRecognition(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.recognition);
      const row = await one<{ fromEmployeeId: string }>(
        tx,
        `SELECT from_employee_id AS "fromEmployeeId" FROM peo_recognitions WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [id, workspaceId],
        'Recognition',
        id,
      );
      if (!scope.isHr && row.fromEmployeeId !== scope.selfEmployeeId) requireHr(scope, 'Only the author or HR can remove a post');
      await tx.query(`UPDATE peo_recognitions SET deleted_at = now() WHERE id = $1`, [id]);
    });
  }

  // --- Skills -----------------------------------------------------------------------------------
  async skills(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills);
      const items = await tx.query(
        `SELECT s.id, s.name, s.category, s.description,
                (SELECT count(*)::int FROM peo_employee_skills es WHERE es.skill_id = s.id) AS holders,
                (SELECT round(avg(es.level), 1)::float FROM peo_employee_skills es WHERE es.skill_id = s.id) AS "avgLevel"
           FROM peo_skills s WHERE s.workspace_id = $1 ORDER BY s.category NULLS LAST, s.name`,
        [workspaceId],
      );
      const requirements = await tx.query(
        `SELECT r.id, r.designation_id AS "designationId", d.name AS designation, r.skill_id AS "skillId", s.name AS skill, r.required_level AS "requiredLevel"
           FROM peo_skill_requirements r JOIN cfg_options d ON d.id = r.designation_id JOIN peo_skills s ON s.id = r.skill_id
          WHERE r.workspace_id = $1 ORDER BY d.name, s.name`,
        [workspaceId],
      );
      const mine = scope.selfEmployeeId ? await this.employeeSkills(tx, scope.selfEmployeeId) : [];
      return { items, requirements, mine, isHr: scope.isHr };
    });
  }

  async createSkill(actor: Actor, workspaceId: string, input: z.infer<typeof skillBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills));
      const taken = await tx.query(`SELECT 1 FROM peo_skills WHERE workspace_id = $1 AND lower(name) = lower($2)`, [workspaceId, input.name]);
      if (taken.length > 0) throw new ConflictError('SKILL_EXISTS', 'That skill is already in the catalog');
      const id = newId();
      await tx.query(`INSERT INTO peo_skills (id, workspace_id, name, category, description) VALUES ($1,$2,$3,$4,$5)`, [
        id,
        workspaceId,
        input.name,
        input.category ?? null,
        input.description ?? null,
      ]);
      return { id };
    });
  }

  async deleteSkill(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills));
      await tx.query(`DELETE FROM peo_skills WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
    });
  }

  async getEmployeeSkills(actor: Actor, workspaceId: string, employeeId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills);
      requireSee(scope, employeeId);
      return { items: await this.employeeSkills(tx, employeeId), gaps: await this.gapsFor(tx, workspaceId, employeeId) };
    });
  }

  /** Self-assessment (unverified), or HR / the manager setting a verified level. */
  async setEmployeeSkill(actor: Actor, workspaceId: string, employeeId: string | 'me', input: z.infer<typeof employeeSkillBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills);
      const id = employeeId === 'me' ? requireSelf(scope) : employeeId;
      const self = id === scope.selfEmployeeId;
      const verifier = scope.isHr || scope.reportIds.includes(id);
      if (!self && !verifier) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the person, their manager or HR can rate skills');
      await one(tx, `SELECT id FROM peo_skills WHERE id = $1 AND workspace_id = $2`, [input.skillId, workspaceId], 'Skill', input.skillId);
      const verified = verifier && !self;
      await tx.query(
        `INSERT INTO peo_employee_skills (id, workspace_id, employee_id, skill_id, level, verified_by, verified_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (employee_id, skill_id) DO UPDATE SET level = EXCLUDED.level, verified_by = EXCLUDED.verified_by,
           verified_at = EXCLUDED.verified_at, updated_at = now()`,
        [newId(), workspaceId, id, input.skillId, input.level, verified ? actor.userId : null, verified ? new Date() : null],
      );
      return { items: await this.employeeSkills(tx, id) };
    });
  }

  async removeEmployeeSkill(actor: Actor, workspaceId: string, employeeId: string | 'me', skillId: string) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills);
      const id = employeeId === 'me' ? requireSelf(scope) : employeeId;
      if (id !== scope.selfEmployeeId && !scope.isHr && !scope.reportIds.includes(id)) requireHr(scope);
      await tx.query(`DELETE FROM peo_employee_skills WHERE employee_id = $1 AND skill_id = $2`, [id, skillId]);
    });
  }

  async setRequirement(actor: Actor, workspaceId: string, input: z.infer<typeof requirementBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills);
      requireHr(scope);
      await one(tx, `SELECT id FROM peo_skills WHERE id = $1 AND workspace_id = $2`, [input.skillId, workspaceId], 'Skill', input.skillId);
      await one(
        tx,
        `SELECT id FROM cfg_options WHERE id = $1 AND kind = 'designation' AND deleted_at IS NULL AND (organization_id IS NULL OR organization_id = $2)`,
        [input.designationId, scope.organizationId],
        'Designation',
        input.designationId,
      );
      await tx.query(
        `INSERT INTO peo_skill_requirements (id, workspace_id, designation_id, skill_id, required_level) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (workspace_id, designation_id, skill_id) DO UPDATE SET required_level = EXCLUDED.required_level`,
        [newId(), workspaceId, input.designationId, input.skillId, input.requiredLevel],
      );
      return { ok: true };
    });
  }

  async removeRequirement(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills));
      await tx.query(`DELETE FROM peo_skill_requirements WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
    });
  }

  /** People × skills, with each person's gaps against their designation's requirements. */
  async matrix(actor: Actor, workspaceId: string, query: z.infer<typeof matrixQuery>) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.skills);
      const ids = visibleIds(scope);
      const people = await tx.query<{ id: string; name: string; designationId: string | null; designation: string | null; department: string | null }>(
        `SELECT e.id, ${EMPLOYEE_NAME('e')} AS name, e.designation_id AS "designationId", ds.name AS designation, dp.name AS department
           FROM peo_employees e LEFT JOIN cfg_options ds ON ds.id = e.designation_id LEFT JOIN cfg_options dp ON dp.id = e.department_id
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active','on_leave','pending')
            AND ($2::uuid IS NULL OR e.department_id = $2) AND ($3::uuid IS NULL OR e.designation_id = $3)
            AND ($4::uuid[] IS NULL OR e.id = ANY($4))
          ORDER BY name LIMIT 500`,
        [workspaceId, query.departmentId ?? null, query.designationId ?? null, ids],
      );
      const personIds = people.map((p) => p.id);
      const levels = await tx.query<{ employeeId: string; skillId: string; level: number; verified: boolean }>(
        `SELECT employee_id AS "employeeId", skill_id AS "skillId", level, verified_at IS NOT NULL AS verified
           FROM peo_employee_skills WHERE employee_id = ANY($1::uuid[])`,
        [personIds],
      );
      const reqs = await tx.query<{ designationId: string; skillId: string; requiredLevel: number }>(
        `SELECT designation_id AS "designationId", skill_id AS "skillId", required_level AS "requiredLevel" FROM peo_skill_requirements WHERE workspace_id = $1`,
        [workspaceId],
      );
      const skills = await tx.query<{ id: string; name: string; category: string | null }>(
        `SELECT id, name, category FROM peo_skills WHERE workspace_id = $1 ORDER BY category NULLS LAST, name`,
        [workspaceId],
      );
      const byPerson = new Map<string, Map<string, { level: number; verified: boolean }>>();
      for (const l of levels) {
        if (!byPerson.has(l.employeeId)) byPerson.set(l.employeeId, new Map());
        byPerson.get(l.employeeId)!.set(l.skillId, { level: l.level, verified: l.verified });
      }
      const gapBySkill = new Map<string, number>();
      const rows = people.map((p) => {
        const held = byPerson.get(p.id) ?? new Map();
        const required = reqs.filter((r) => r.designationId === p.designationId);
        const gaps = required
          .filter((r) => (held.get(r.skillId)?.level ?? 0) < r.requiredLevel)
          .map((r) => ({ skillId: r.skillId, required: r.requiredLevel, current: held.get(r.skillId)?.level ?? 0 }));
        for (const g of gaps) gapBySkill.set(g.skillId, (gapBySkill.get(g.skillId) ?? 0) + 1);
        return {
          ...p,
          levels: Object.fromEntries([...held.entries()]),
          required: Object.fromEntries(required.map((r) => [r.skillId, r.requiredLevel])),
          gaps,
          coverage: required.length === 0 ? null : Math.round((100 * (required.length - gaps.length)) / required.length),
        };
      });
      return {
        skills,
        rows,
        gapsBySkill: skills.map((s) => ({ skillId: s.id, name: s.name, peopleBelow: gapBySkill.get(s.id) ?? 0 })).filter((g) => g.peopleBelow > 0),
      };
    });
  }

  // --- Succession ----------------------------------------------------------------------------------
  async listPlans(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.succession);
      if (!scope.isHr && scope.reportIds.length === 0) requireHr(scope, 'Succession plans are visible to HR and managers');
      const plans = await tx.query<Record<string, unknown> & { id: string }>(
        `SELECT p.id, p.title, p.designation_id AS "designationId", d.name AS designation, p.incumbent_employee_id AS "incumbentId",
                ${EMPLOYEE_NAME('i')} AS "incumbentName", p.criticality, p.vacancy_risk AS "vacancyRisk", p.notes, p.status, p.updated_at AS "updatedAt"
           FROM peo_succession_plans p LEFT JOIN cfg_options d ON d.id = p.designation_id LEFT JOIN peo_employees i ON i.id = p.incumbent_employee_id
          WHERE p.workspace_id = $1 ORDER BY (p.status = 'active') DESC,
                array_position(ARRAY['critical','high','medium','low'], p.criticality), p.title`,
        [workspaceId],
      );
      const candidates = await tx.query<{ planId: string; readiness: string }>(
        `SELECT c.id, c.plan_id AS "planId", c.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", e.job_title AS "jobTitle",
                c.readiness, c.notes
           FROM peo_succession_candidates c JOIN peo_succession_plans p ON p.id = c.plan_id JOIN peo_employees e ON e.id = c.employee_id
          WHERE p.workspace_id = $1 ORDER BY array_position(ARRAY['ready_now','one_to_two_years','three_plus_years'], c.readiness)`,
        [workspaceId],
      );
      const items = plans.map((p) => {
        const bench = candidates.filter((c) => c.planId === p.id);
        return {
          ...p,
          candidates: bench,
          benchStrength: bench.some((c) => c.readiness === 'ready_now') ? 'strong' : bench.length > 0 ? 'developing' : 'none',
        };
      });
      return { items, isHr: scope.isHr };
    });
  }

  async savePlan(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof successionBody> | z.infer<typeof successionPatch>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.succession));
      if (input.incumbentEmployeeId) await employeeRef(tx, workspaceId, input.incumbentEmployeeId);
      if (id === null) {
        const body = input as z.infer<typeof successionBody>;
        const planId = newId();
        await tx.query(
          `INSERT INTO peo_succession_plans (id, workspace_id, title, designation_id, incumbent_employee_id, criticality, vacancy_risk, notes, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [planId, workspaceId, body.title, body.designationId ?? null, body.incumbentEmployeeId ?? null, body.criticality, body.vacancyRisk, body.notes ?? null, actor.userId],
        );
        return { id: planId };
      }
      await one(tx, `SELECT id FROM peo_succession_plans WHERE id = $1 AND workspace_id = $2`, [id, workspaceId], 'Succession plan', id);
      const patch = input as z.infer<typeof successionPatch>;
      await tx.query(
        `UPDATE peo_succession_plans SET title = coalesce($2, title),
           designation_id = CASE WHEN $3::boolean THEN $4::uuid ELSE designation_id END,
           incumbent_employee_id = CASE WHEN $5::boolean THEN $6::uuid ELSE incumbent_employee_id END,
           criticality = coalesce($7, criticality), vacancy_risk = coalesce($8, vacancy_risk),
           notes = CASE WHEN $9::boolean THEN $10 ELSE notes END, status = coalesce($11, status), updated_at = now()
         WHERE id = $1`,
        [
          id,
          patch.title ?? null,
          patch.designationId !== undefined,
          patch.designationId ?? null,
          patch.incumbentEmployeeId !== undefined,
          patch.incumbentEmployeeId ?? null,
          patch.criticality ?? null,
          patch.vacancyRisk ?? null,
          patch.notes !== undefined,
          patch.notes ?? null,
          patch.status ?? null,
        ],
      );
      return { id };
    });
  }

  async addCandidate(actor: Actor, workspaceId: string, planId: string, input: z.infer<typeof candidateBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.succession));
      const plan = await one<{ incumbentId: string | null }>(
        tx,
        `SELECT incumbent_employee_id AS "incumbentId" FROM peo_succession_plans WHERE id = $1 AND workspace_id = $2`,
        [planId, workspaceId],
        'Succession plan',
        planId,
      );
      if (plan.incumbentId === input.employeeId) throw new ValidationError({ employeeId: 'The incumbent cannot succeed themselves' });
      await employeeRef(tx, workspaceId, input.employeeId);
      await tx.query(
        `INSERT INTO peo_succession_candidates (id, plan_id, employee_id, readiness, notes) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (plan_id, employee_id) DO UPDATE SET readiness = EXCLUDED.readiness, notes = EXCLUDED.notes`,
        [newId(), planId, input.employeeId, input.readiness, input.notes ?? null],
      );
      return { ok: true };
    });
  }

  async removeCandidate(actor: Actor, workspaceId: string, planId: string, employeeId: string) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.succession));
      await tx.query(
        `DELETE FROM peo_succession_candidates c USING peo_succession_plans p WHERE c.plan_id = p.id AND p.id = $1 AND p.workspace_id = $2 AND c.employee_id = $3`,
        [planId, workspaceId, employeeId],
      );
    });
  }

  /** Ranks people by how well their skills meet the plan role's requirements. */
  async suggestions(actor: Actor, workspaceId: string, planId: string) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.succession));
      const plan = await one<{ designationId: string | null; incumbentId: string | null }>(
        tx,
        `SELECT designation_id AS "designationId", incumbent_employee_id AS "incumbentId" FROM peo_succession_plans WHERE id = $1 AND workspace_id = $2`,
        [planId, workspaceId],
        'Succession plan',
        planId,
      );
      if (!plan.designationId) return { items: [], reason: 'Set the role (designation) on the plan to get suggestions' };
      const items = await tx.query(
        `WITH req AS (SELECT skill_id, required_level FROM peo_skill_requirements WHERE workspace_id = $1 AND designation_id = $2)
         SELECT e.id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", e.job_title AS "jobTitle",
                count(r.skill_id) FILTER (WHERE es.level >= r.required_level)::int AS met,
                (SELECT count(*)::int FROM req) AS required,
                round(100.0 * count(r.skill_id) FILTER (WHERE es.level >= r.required_level) / nullif((SELECT count(*) FROM req), 0))::int AS "matchPct"
           FROM peo_employees e CROSS JOIN req r
           LEFT JOIN peo_employee_skills es ON es.employee_id = e.id AND es.skill_id = r.skill_id
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'active' AND e.id IS DISTINCT FROM $3::uuid
            AND NOT EXISTS (SELECT 1 FROM peo_succession_candidates c WHERE c.plan_id = $4 AND c.employee_id = e.id)
          GROUP BY e.id HAVING count(r.skill_id) FILTER (WHERE es.level >= r.required_level) > 0
          ORDER BY "matchPct" DESC, "employeeName" LIMIT 10`,
        [workspaceId, plan.designationId, plan.incumbentId, planId],
      );
      return { items, reason: items.length === 0 ? 'Nobody has rated skills that match this role yet' : null };
    });
  }

  // --- Auto-assignment --------------------------------------------------------------------------------
  async listRules(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.assignments));
      const items = await tx.query(
        `SELECT ${RULE_SELECT}, r.last_run_at AS "lastRunAt",
                coalesce(p.title, c.title) AS "targetTitle",
                CASE WHEN r.target_kind = 'policy'
                     THEN (SELECT count(*)::int FROM peo_policy_assignments a WHERE a.rule_id = r.id)
                     ELSE (SELECT count(*)::int FROM peo_learning_enrollments en WHERE en.rule_id = r.id) END AS assigned,
                CASE WHEN r.target_kind = 'policy'
                     THEN (SELECT count(*)::int FROM peo_policy_assignments a JOIN peo_policy_acknowledgements k
                             ON k.policy_id = a.policy_id AND k.employee_id = a.employee_id WHERE a.rule_id = r.id)
                     ELSE (SELECT count(*)::int FROM peo_learning_enrollments en WHERE en.rule_id = r.id AND en.status = 'completed') END AS done
           FROM peo_assignment_rules r
           LEFT JOIN peo_policies p ON r.target_kind = 'policy' AND p.id = r.target_id
           LEFT JOIN peo_learning_courses c ON r.target_kind = 'course' AND c.id = r.target_id
          WHERE r.workspace_id = $1 ORDER BY r.is_active DESC, r.name`,
        [workspaceId],
      );
      return { items };
    });
  }

  async saveRule(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof ruleBody> | z.infer<typeof rulePatch>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.assignments));
      if (input.targetKind && input.targetId) await this.assertTarget(tx, workspaceId, input.targetKind, input.targetId);
      if (input.audience && input.audience !== 'all' && !input.audienceValue) throw new ValidationError({ audienceValue: 'Choose who the rule applies to' });
      if (id === null) {
        const body = input as z.infer<typeof ruleBody>;
        const ruleId = newId();
        await tx.query(
          `INSERT INTO peo_assignment_rules (id, workspace_id, name, target_kind, target_id, audience, audience_value, due_days, on_hire, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [ruleId, workspaceId, body.name, body.targetKind, body.targetId, body.audience, body.audience === 'all' ? null : (body.audienceValue ?? null), body.dueDays, body.onHire, actor.userId],
        );
        return { id: ruleId };
      }
      await one(tx, `SELECT id FROM peo_assignment_rules WHERE id = $1 AND workspace_id = $2`, [id, workspaceId], 'Assignment rule', id);
      const patch = input as z.infer<typeof rulePatch>;
      await tx.query(
        `UPDATE peo_assignment_rules SET name = coalesce($2, name), target_kind = coalesce($3, target_kind), target_id = coalesce($4, target_id),
           audience = coalesce($5, audience), audience_value = CASE WHEN $6::boolean THEN $7 ELSE audience_value END,
           due_days = coalesce($8, due_days), on_hire = coalesce($9, on_hire), is_active = coalesce($10, is_active), updated_at = now()
         WHERE id = $1`,
        [
          id,
          patch.name ?? null,
          patch.targetKind ?? null,
          patch.targetId ?? null,
          patch.audience ?? null,
          patch.audienceValue !== undefined,
          patch.audienceValue ?? null,
          patch.dueDays ?? null,
          patch.onHire ?? null,
          patch.isActive ?? null,
        ],
      );
      return { id };
    });
  }

  /** Applies a rule to everyone it matches today (existing staff); returns how many were newly assigned. */
  async runRule(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.assignments);
      requireHr(scope);
      const rule = await one<Rule>(tx, `SELECT ${RULE_SELECT} FROM peo_assignment_rules r WHERE r.id = $1 AND r.workspace_id = $2`, [id, workspaceId], 'Assignment rule', id);
      if (!rule.isActive) throw new ConflictError('RULE_INACTIVE', 'Activate the rule before running it');
      const assigned = await applyRule(tx, rule, null);
      await tx.query(`UPDATE peo_assignment_rules SET last_run_at = now() WHERE id = $1`, [id]);
      await this.notifyAssigned(tx, scope, rule, assigned, actor.userId);
      return { id, assigned: assigned.length };
    });
  }

  /** New hires: every active on-hire rule that matches them (called from the `employee.created` event). */
  async applyOnHire(tx: SqlExecutor, workspaceId: string, employeeId: string): Promise<number> {
    const rules = await tx.query<Rule>(`SELECT ${RULE_SELECT} FROM peo_assignment_rules r WHERE r.workspace_id = $1 AND r.is_active AND r.on_hire`, [workspaceId]);
    let total = 0;
    for (const rule of rules) total += (await applyRule(tx, rule, employeeId)).length;
    return total;
  }

  /** What the caller has been asked to read or learn, with due dates. */
  async myAssignments(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.assignments);
      const self = requireSelf(scope);
      const policies = await tx.query(
        `SELECT a.policy_id AS id, p.title, to_char(a.due_date, 'YYYY-MM-DD') AS "dueDate", k.acknowledged_at AS "doneAt"
           FROM peo_policy_assignments a JOIN peo_policies p ON p.id = a.policy_id AND p.deleted_at IS NULL
           LEFT JOIN peo_policy_acknowledgements k ON k.policy_id = a.policy_id AND k.employee_id = a.employee_id
          WHERE a.employee_id = $1 ORDER BY (k.acknowledged_at IS NULL) DESC, a.due_date NULLS LAST`,
        [self],
      );
      const courses = await tx.query(
        `SELECT en.course_id AS id, c.title, en.status, to_char(en.due_date, 'YYYY-MM-DD') AS "dueDate", en.completed_at AS "doneAt"
           FROM peo_learning_enrollments en JOIN peo_learning_courses c ON c.id = en.course_id AND c.deleted_at IS NULL
          WHERE en.employee_id = $1 AND en.due_date IS NOT NULL ORDER BY (en.status <> 'completed') DESC, en.due_date`,
        [self],
      );
      return { policies, courses };
    });
  }

  // --- internals ------------------------------------------------------------------------------------
  private async reports(tx: SqlExecutor, workspaceId: string, managerId: string | null) {
    if (!managerId) return [];
    return tx.query(
      `SELECT e.id, ${EMPLOYEE_NAME('e')} AS name, e.job_title AS "jobTitle",
              (SELECT max(o.scheduled_for) FROM peo_one_on_ones o WHERE o.employee_id = e.id AND o.manager_employee_id = $2 AND o.status = 'completed') AS "lastOneOnOne",
              (SELECT min(o.scheduled_for) FROM peo_one_on_ones o WHERE o.employee_id = e.id AND o.manager_employee_id = $2 AND o.status = 'scheduled') AS "nextOneOnOne"
         FROM peo_employees e WHERE e.workspace_id = $1 AND e.manager_id = $2 AND e.deleted_at IS NULL AND e.status <> 'terminated'
        ORDER BY name`,
      [workspaceId, managerId],
    );
  }

  private async employeeSkills(tx: SqlExecutor, employeeId: string) {
    return tx.query(
      `SELECT es.skill_id AS "skillId", s.name, s.category, es.level, es.verified_at IS NOT NULL AS verified, es.updated_at AS "updatedAt"
         FROM peo_employee_skills es JOIN peo_skills s ON s.id = es.skill_id WHERE es.employee_id = $1 ORDER BY s.name`,
      [employeeId],
    );
  }

  private async gapsFor(tx: SqlExecutor, workspaceId: string, employeeId: string) {
    return tx.query(
      `SELECT r.skill_id AS "skillId", s.name, r.required_level AS required, coalesce(es.level, 0) AS current
         FROM peo_employees e JOIN peo_skill_requirements r ON r.designation_id = e.designation_id AND r.workspace_id = $1
         JOIN peo_skills s ON s.id = r.skill_id
         LEFT JOIN peo_employee_skills es ON es.employee_id = e.id AND es.skill_id = r.skill_id
        WHERE e.id = $2 AND coalesce(es.level, 0) < r.required_level ORDER BY s.name`,
      [workspaceId, employeeId],
    );
  }

  private async assertTarget(tx: SqlExecutor, workspaceId: string, kind: 'policy' | 'course', id: string): Promise<void> {
    const table = kind === 'policy' ? 'peo_policies' : 'peo_learning_courses';
    const ok = await tx.query(`SELECT 1 FROM ${table} WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
    if (ok.length === 0) throw new ValidationError({ targetId: `Unknown ${kind}` });
  }

  private async notifyAssigned(tx: SqlExecutor, scope: HrScope, rule: Rule, employeeIds: string[], actorId: string): Promise<void> {
    if (employeeIds.length === 0) return;
    const users = await tx.query<{ userId: string }>(
      `SELECT user_id AS "userId" FROM peo_employees WHERE id = ANY($1::uuid[]) AND user_id IS NOT NULL`,
      [employeeIds],
    );
    await this.deps.notifier.notifyMany(
      tx,
      users.map((u) => u.userId),
      {
        workspaceId: scope.workspaceId,
        kind: `assignment.${rule.targetKind}`,
        title: rule.targetKind === 'policy' ? 'A policy needs your acknowledgement' : 'A course has been assigned to you',
        body: rule.dueDays > 0 ? `Due within ${rule.dueDays} day(s).` : undefined,
        actionUrl: pageUrl(scope, rule.targetKind === 'policy' ? 'policies' : 'learning'),
        actorId,
      },
    );
  }
}

/** Assigns a rule's target to matching active employees (or one new hire). Returns the newly assigned ids. */
async function applyRule(tx: SqlExecutor, rule: Rule, onlyEmployeeId: string | null): Promise<string[]> {
  const audience =
    rule.audience === 'department'
      ? `AND e.department_id::text = $3`
      : rule.audience === 'designation'
        ? `AND e.designation_id::text = $3`
        : rule.audience === 'employment_type'
          ? `AND e.employment_type = $3`
          : `AND ($3::text IS NULL OR true)`;
  const base = `FROM peo_employees e WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active','pending','on_leave')
                ${audience} AND ($4::uuid IS NULL OR e.id = $4)`;
  const params = [rule.workspaceId, rule.targetId, rule.audienceValue, onlyEmployeeId, rule.dueDays, rule.id];
  if (rule.targetKind === 'policy') {
    const published = await tx.query(`SELECT 1 FROM peo_policies WHERE id = $1 AND status = 'published' AND deleted_at IS NULL`, [rule.targetId]);
    if (published.length === 0) return [];
    const rows = await tx.query<{ employeeId: string }>(
      `INSERT INTO peo_policy_assignments (id, workspace_id, policy_id, employee_id, rule_id, due_date)
       SELECT gen_random_uuid(), $1, $2, e.id, $6, current_date + $5::int ${base}
          AND NOT EXISTS (SELECT 1 FROM peo_policy_acknowledgements k WHERE k.policy_id = $2 AND k.employee_id = e.id)
       ON CONFLICT (policy_id, employee_id) DO NOTHING
       RETURNING employee_id AS "employeeId"`,
      params,
    );
    return rows.map((r) => r.employeeId);
  }
  const open = await tx.query(`SELECT 1 FROM peo_learning_courses WHERE id = $1 AND status = 'open' AND deleted_at IS NULL`, [rule.targetId]);
  if (open.length === 0) return [];
  const rows = await tx.query<{ employeeId: string }>(
    `INSERT INTO peo_learning_enrollments (id, workspace_id, course_id, employee_id, status, due_date, rule_id)
     SELECT gen_random_uuid(), $1, $2, e.id, 'enrolled', current_date + $5::int, $6 ${base}
     ON CONFLICT (course_id, employee_id) DO NOTHING
     RETURNING employee_id AS "employeeId"`,
    params,
  );
  return rows.map((r) => r.employeeId);
}
