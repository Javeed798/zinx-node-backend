import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { json, RECRUIT_SLUGS, uniqueStrings } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import { languageById } from '../runner/languages.js';
import type { assessmentBody, questionBody, questionListQuery } from '../schemas.js';
import type { CodeExecutionService, CodingConfig, RunRequest, SqlConfig } from './code-execution.service.js';

export type QuestionRow = {
  id: string;
  type: string;
  title: string;
  prompt: string;
  difficulty: string;
  category: string | null;
  skills: string[];
  tags: string[];
  points: number;
  options: { id: string; text: string; correct?: boolean }[];
  expectedAnswer: string | null;
  coding: CodingConfig | null;
  sqlConfig: SqlConfig | null;
  timeLimitSeconds: number | null;
  isActive: boolean;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  usage?: number;
};

export const QUESTION_SELECT = `
  SELECT q.id, q.type, q.title, q.prompt, q.difficulty, q.category, q.skills, q.tags, q.points, q.options,
         q.expected_answer AS "expectedAnswer", q.coding, q.sql_config AS "sqlConfig", q.time_limit_seconds AS "timeLimitSeconds",
         q.is_active AS "isActive", q.created_by AS "createdBy", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName",
         q.created_at AS "createdAt", q.updated_at AS "updatedAt"
    FROM ats_questions q JOIN core_users u ON u.id = q.created_by`;

export type AssessmentItem = { questionId: string; points?: number; section?: string | null };

export type AssessmentRow = {
  id: string;
  name: string;
  description: string | null;
  kind: string;
  durationMinutes: number;
  randomize: boolean;
  pickCount: number | null;
  passScorePct: number;
  items: AssessmentItem[];
  allowedLanguages: string[];
  settings: Record<string, unknown>;
  status: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
};

export const ASSESSMENT_SELECT = `
  SELECT a.id, a.name, a.description, a.kind, a.duration_minutes AS "durationMinutes", a.randomize, a.pick_count AS "pickCount",
         a.pass_score_pct AS "passScorePct", a.items, a.allowed_languages AS "allowedLanguages", a.settings, a.status,
         a.created_by AS "createdBy", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName",
         a.created_at AS "createdAt", a.updated_at AS "updatedAt"
    FROM ats_assessments a JOIN core_users u ON u.id = a.created_by`;

type QuestionInput = z.infer<typeof questionBody>;

/** Structural checks the zod schema cannot express (per question type). */
function validateQuestion(body: QuestionInput) {
  const errors: Record<string, string> = {};
  const choice = ['mcq', 'multi', 'logical', 'aptitude'].includes(body.type);
  if (choice) {
    if (body.options.length < 2) errors.options = 'Add at least two options';
    const correct = body.options.filter((o) => o.correct).length;
    if (correct === 0) errors.options = 'Mark the correct answer';
    if ((body.type === 'mcq' || body.type === 'logical' || body.type === 'aptitude') && correct > 1) errors.options = 'Single-choice questions have exactly one correct answer';
    const ids = new Set(body.options.map((o) => o.id));
    if (ids.size !== body.options.length) errors.options = 'Option ids must be unique';
  }
  if (body.type === 'coding') {
    if (!body.coding) errors.coding = 'Coding configuration is required';
    else {
      if (!body.coding.testCases.length) errors.coding = 'Add at least one test case';
      const bad = body.coding.allowedLanguages.find((l) => !languageById(l) || l === 'sql');
      if (bad) errors.coding = `Unknown language: ${bad}`;
      const ids = new Set(body.coding.testCases.map((t) => t.id));
      if (ids.size !== body.coding.testCases.length) errors.coding = 'Test case ids must be unique';
    }
  }
  if (body.type === 'sql' && !body.sqlConfig) errors.sqlConfig = 'SQL schema and expected query are required';
  if (Object.keys(errors).length) throw new ValidationError(errors);
}

export class QuestionBankService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly code: CodeExecutionService,
  ) {}

  private async scopeFor(tx: SqlExecutor, actor: Actor, workspaceId: string, level: number) {
    const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.assessments);
    this.access.require(scope, RECRUIT_SLUGS.assessments, level, 'You do not have access to the question bank');
    return scope;
  }

  // --- Questions --------------------------------------------------------------

  async listQuestions(actor: Actor, workspaceId: string, query: z.infer<typeof questionListQuery>) {
    return this.sql.read(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.READ);
      const where = ['q.workspace_id = $1', 'q.deleted_at IS NULL'];
      const params: unknown[] = [workspaceId];
      const add = (clause: string, value: unknown) => {
        params.push(value);
        where.push(clause.replaceAll('$?', `$${params.length}`));
      };
      if (query.q) add(`(q.title ILIKE $? OR q.prompt ILIKE $? OR EXISTS (SELECT 1 FROM unnest(q.tags) t WHERE t ILIKE $?))`, `%${query.q}%`);
      if (query.type) add('q.type = $?', query.type);
      if (query.difficulty) add('q.difficulty = $?', query.difficulty);
      if (query.skill) add('lower($?) = ANY(SELECT lower(s) FROM unnest(q.skills) s)', query.skill);
      if (query.category) add('q.category = $?', query.category);
      const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), 200);
      const page = query.page ?? 1;
      const [countRow] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_questions q WHERE ${where.join(' AND ')}`, params);
      const rows = await tx.query<QuestionRow>(
        `${QUESTION_SELECT} WHERE ${where.join(' AND ')} ORDER BY q.updated_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        params,
      );
      const facets = await tx.query<{ type: string; difficulty: string; category: string | null; n: number }>(
        `SELECT type, difficulty, category, count(*)::int AS n FROM ats_questions WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY 1, 2, 3`,
        [workspaceId],
      );
      const usage = rows.length
        ? await tx.query<{ id: string; n: number }>(
            `SELECT (item->>'questionId')::uuid AS id, count(*)::int AS n
               FROM ats_assessments a, jsonb_array_elements(a.items) item
              WHERE a.workspace_id = $1 AND a.deleted_at IS NULL AND (item->>'questionId')::uuid = ANY($2::uuid[])
              GROUP BY 1`,
            [workspaceId, rows.map((r) => r.id)],
          )
        : [];
      const usageMap = new Map(usage.map((u) => [u.id, u.n]));
      return {
        items: rows.map((r) => ({ ...r, usage: usageMap.get(r.id) ?? 0 })),
        total: countRow?.n ?? 0,
        page,
        pageSize,
        facets,
      };
    });
  }

  async getQuestion(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.READ);
      return this.loadQuestion(tx, workspaceId, id);
    });
  }

  async loadQuestion(tx: SqlExecutor, workspaceId: string, id: string): Promise<QuestionRow> {
    const [row] = await tx.query<QuestionRow>(`${QUESTION_SELECT} WHERE q.id = $1 AND q.workspace_id = $2 AND q.deleted_at IS NULL`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Question', id);
    return row;
  }

  async createQuestion(actor: Actor, workspaceId: string, body: QuestionInput) {
    validateQuestion(body);
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.WRITE);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_questions
           (id, workspace_id, type, title, prompt, difficulty, category, skills, tags, points, options, expected_answer,
            coding, sql_config, time_limit_seconds, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          id, workspaceId, body.type, body.title, body.prompt, body.difficulty, body.category ?? null,
          uniqueStrings(body.skills), uniqueStrings(body.tags), body.points, json(body.options), body.expectedAnswer ?? null,
          body.coding ? json(body.coding) : null, body.sqlConfig ? json(body.sqlConfig) : null, body.timeLimitSeconds ?? null,
          body.isActive, actor.userId,
        ],
      );
      return this.loadQuestion(tx, workspaceId, id);
    });
  }

  async updateQuestion(actor: Actor, workspaceId: string, id: string, body: QuestionInput) {
    validateQuestion(body);
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.UPDATE);
      await this.loadQuestion(tx, workspaceId, id);
      await tx.query(
        `UPDATE ats_questions
            SET type = $3, title = $4, prompt = $5, difficulty = $6, category = $7, skills = $8, tags = $9, points = $10,
                options = $11, expected_answer = $12, coding = $13, sql_config = $14, time_limit_seconds = $15, is_active = $16,
                updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [
          id, workspaceId, body.type, body.title, body.prompt, body.difficulty, body.category ?? null,
          uniqueStrings(body.skills), uniqueStrings(body.tags), body.points, json(body.options), body.expectedAnswer ?? null,
          body.coding ? json(body.coding) : null, body.sqlConfig ? json(body.sqlConfig) : null, body.timeLimitSeconds ?? null,
          body.isActive,
        ],
      );
      return this.loadQuestion(tx, workspaceId, id);
    });
  }

  async duplicateQuestion(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.WRITE);
      await this.loadQuestion(tx, workspaceId, id);
      const copy = randomUUID();
      await tx.query(
        `INSERT INTO ats_questions
           (id, workspace_id, type, title, prompt, difficulty, category, skills, tags, points, options, expected_answer,
            coding, sql_config, time_limit_seconds, is_active, created_by)
         SELECT $3, workspace_id, type, left(title || ' (copy)', 300), prompt, difficulty, category, skills, tags, points, options,
                expected_answer, coding, sql_config, time_limit_seconds, is_active, $4
           FROM ats_questions WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, copy, actor.userId],
      );
      return this.loadQuestion(tx, workspaceId, copy);
    });
  }

  async removeQuestion(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.DELETE);
      await this.loadQuestion(tx, workspaceId, id);
      await tx.query(`UPDATE ats_questions SET deleted_at = now(), is_active = false WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      return { ok: true };
    });
  }

  /** Lets authors validate a reference solution against every test, hidden ones included. */
  async tryQuestion(actor: Actor, workspaceId: string, id: string, req: RunRequest) {
    const question = await this.sql.read(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.WRITE);
      return this.loadQuestion(tx, workspaceId, id);
    });
    return this.code.execute(
      { workspaceId, actorType: 'user', actorId: actor.userId, audience: 'staff' },
      { ...req, mode: req.mode === 'run' ? 'run' : 'submit' },
      question,
    );
  }

  /** Free-form execution for staff (e.g. scratchpad in the question editor). */
  async runScratch(actor: Actor, workspaceId: string, req: RunRequest & { questionId?: string }) {
    const question = await this.sql.read(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.READ);
      return req.questionId ? this.loadQuestion(tx, workspaceId, req.questionId) : null;
    });
    return this.code.execute({ workspaceId, actorType: 'user', actorId: actor.userId, audience: 'staff' }, req, question);
  }

  // --- Assessment templates ----------------------------------------------------

  async listAssessments(actor: Actor, workspaceId: string, query: { q?: string; status?: string }) {
    return this.sql.read(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.READ);
      const params: unknown[] = [workspaceId];
      let filter = '';
      if (query.q) {
        params.push(`%${query.q}%`);
        filter += ` AND a.name ILIKE $${params.length}`;
      }
      if (query.status) {
        params.push(query.status);
        filter += ` AND a.status = $${params.length}`;
      } else filter += ` AND a.status <> 'archived'`;
      const rows = await tx.query<AssessmentRow & { invited: number; submitted: number; avgScore: number | null; passRate: number | null }>(
        `${ASSESSMENT_SELECT.replace('FROM ats_assessments a', `,
               (SELECT count(*)::int FROM ats_assessment_invites i WHERE i.assessment_id = a.id AND i.status <> 'cancelled') AS invited,
               (SELECT count(*)::int FROM ats_assessment_invites i WHERE i.assessment_id = a.id AND i.status IN ('submitted','graded')) AS submitted,
               (SELECT round(avg(i.score_pct), 1)::float FROM ats_assessment_invites i WHERE i.assessment_id = a.id AND i.score_pct IS NOT NULL) AS "avgScore",
               (SELECT round(100.0 * count(*) FILTER (WHERE i.score_pct >= a.pass_score_pct) / NULLIF(count(*), 0), 1)::float
                  FROM ats_assessment_invites i WHERE i.assessment_id = a.id AND i.score_pct IS NOT NULL) AS "passRate"
          FROM ats_assessments a`)}
         WHERE a.workspace_id = $1 AND a.deleted_at IS NULL ${filter}
         ORDER BY a.updated_at DESC`,
        params,
      );
      return { items: rows.map((r) => ({ ...r, questionCount: r.items.length })) };
    });
  }

  async loadAssessment(tx: SqlExecutor, workspaceId: string, id: string): Promise<AssessmentRow> {
    const [row] = await tx.query<AssessmentRow>(`${ASSESSMENT_SELECT} WHERE a.id = $1 AND a.workspace_id = $2 AND a.deleted_at IS NULL`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Assessment', id);
    return row;
  }

  async getAssessment(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.READ);
      const row = await this.loadAssessment(tx, workspaceId, id);
      const questions = row.items.length
        ? await tx.query<QuestionRow>(`${QUESTION_SELECT} WHERE q.id = ANY($1::uuid[]) AND q.workspace_id = $2`, [row.items.map((i) => i.questionId), workspaceId])
        : [];
      const byId = new Map(questions.map((q) => [q.id, q]));
      const items = row.items.map((item) => {
        const q = byId.get(item.questionId);
        return { ...item, points: item.points ?? q?.points ?? 0, question: q ?? null };
      });
      const [stats] = await tx.query<{ invited: number; started: number; submitted: number; graded: number; avgScore: number | null; passRate: number | null }>(
        `SELECT count(*) FILTER (WHERE status <> 'cancelled')::int AS invited,
                count(*) FILTER (WHERE status = 'started')::int AS started,
                count(*) FILTER (WHERE status IN ('submitted','graded'))::int AS submitted,
                count(*) FILTER (WHERE status = 'graded')::int AS graded,
                round(avg(score_pct), 1)::float AS "avgScore",
                round(100.0 * count(*) FILTER (WHERE score_pct >= $2) / NULLIF(count(*) FILTER (WHERE score_pct IS NOT NULL), 0), 1)::float AS "passRate"
           FROM ats_assessment_invites WHERE assessment_id = $1`,
        [id, row.passScorePct],
      );
      const totalPoints = items.reduce((n, i) => n + i.points, 0);
      return { ...row, items, totalPoints, stats };
    });
  }

  private async validateItems(tx: SqlExecutor, workspaceId: string, body: z.infer<typeof assessmentBody>) {
    const ids = uniqueStrings(body.items.map((i) => i.questionId));
    if (ids.length !== body.items.length) throw new ValidationError({ items: 'A question can only appear once' });
    if (!ids.length && body.status === 'active') throw new ValidationError({ items: 'Add at least one question' });
    if (ids.length) {
      const found = await tx.query<{ id: string }>(`SELECT id FROM ats_questions WHERE id = ANY($1::uuid[]) AND workspace_id = $2 AND deleted_at IS NULL`, [ids, workspaceId]);
      if (found.length !== ids.length) throw new ValidationError({ items: 'One or more questions no longer exist' });
    }
    if (body.pickCount && body.pickCount > ids.length) throw new ValidationError({ pickCount: 'Pick count cannot exceed the number of questions' });
    const badLang = body.allowedLanguages.find((l) => !languageById(l));
    if (badLang) throw new ValidationError({ allowedLanguages: `Unknown language: ${badLang}` });
  }

  async createAssessment(actor: Actor, workspaceId: string, body: z.infer<typeof assessmentBody>) {
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.WRITE);
      await this.validateItems(tx, workspaceId, body);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_assessments
           (id, workspace_id, name, description, kind, duration_minutes, randomize, pick_count, pass_score_pct, items, allowed_languages, settings, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, workspaceId, body.name, body.description ?? null, body.kind, body.durationMinutes, body.randomize, body.pickCount ?? null, body.passScorePct, json(body.items), body.allowedLanguages, json(body.settings), body.status, actor.userId],
      );
      return this.loadAssessment(tx, workspaceId, id);
    });
  }

  async updateAssessment(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof assessmentBody>) {
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.UPDATE);
      await this.loadAssessment(tx, workspaceId, id);
      await this.validateItems(tx, workspaceId, body);
      const [live] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_assessment_invites WHERE assessment_id = $1 AND status = 'started'`, [id]);
      if ((live?.n ?? 0) > 0) throw new ConflictError('ASSESSMENT_IN_PROGRESS', 'Candidates are taking this assessment right now — duplicate it to make changes');
      await tx.query(
        `UPDATE ats_assessments
            SET name = $3, description = $4, kind = $5, duration_minutes = $6, randomize = $7, pick_count = $8, pass_score_pct = $9,
                items = $10, allowed_languages = $11, settings = $12, status = $13, updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, body.name, body.description ?? null, body.kind, body.durationMinutes, body.randomize, body.pickCount ?? null, body.passScorePct, json(body.items), body.allowedLanguages, json(body.settings), body.status],
      );
      return this.loadAssessment(tx, workspaceId, id);
    });
  }

  async duplicateAssessment(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.WRITE);
      await this.loadAssessment(tx, workspaceId, id);
      const copy = randomUUID();
      await tx.query(
        `INSERT INTO ats_assessments
           (id, workspace_id, name, description, kind, duration_minutes, randomize, pick_count, pass_score_pct, items, allowed_languages, settings, status, created_by)
         SELECT $3, workspace_id, left(name || ' (copy)', 200), description, kind, duration_minutes, randomize, pick_count, pass_score_pct,
                items, allowed_languages, settings, 'draft', $4
           FROM ats_assessments WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, copy, actor.userId],
      );
      return this.loadAssessment(tx, workspaceId, copy);
    });
  }

  async archiveAssessment(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.scopeFor(tx, actor, workspaceId, AccessLevel.DELETE);
      await this.loadAssessment(tx, workspaceId, id);
      await tx.query(`UPDATE ats_assessments SET status = 'archived', updated_at = now() WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      return { ok: true };
    });
  }
}
