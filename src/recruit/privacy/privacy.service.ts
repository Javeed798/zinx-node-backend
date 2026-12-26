import { randomUUID } from 'node:crypto';

import type { Logger } from '../../common/logger.js';
import { AppError } from '../../errors/app-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { type ActorRef, audit, RECRUIT_SLUGS, userName } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import { CandidateEraser, type ErasureReport } from './candidate-eraser.js';
import { exportCandidateAccount, exportWorkspaceCandidate } from './candidate-export.js';
import { CANDIDATE_DATA_MAP, requestDueAt, retentionCutoff } from './data-map.js';
import type { StoragePurgeQueue } from './storage-purge.js';

export type PrivacyPolicy = { candidateRetentionMonths: number | null; privacyRequestDays: number };

export type PrivacyRequestRow = {
  id: string;
  candidateId: string;
  candidateName: string;
  status: 'pending' | 'completed' | 'declined' | 'cancelled';
  source: 'candidate' | 'staff' | 'retention';
  reason: string | null;
  declineReason: string | null;
  dueAt: string;
  requestedAt: string;
  resolvedAt: string | null;
  resolvedByName: string | null;
  hired: boolean;
};

const DEFAULT_REQUEST_DAYS = 30;

export class RecruitPrivacyService {
  readonly eraser: CandidateEraser;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    readonly purge: StoragePurgeQueue,
    private readonly logger: Logger,
  ) {
    this.eraser = new CandidateEraser(purge);
  }

  dataMap() {
    return Object.entries(CANDIDATE_DATA_MAP).map(([table, entry]) => ({ table, ...entry }));
  }

  // --- Staff ---------------------------------------------------------------------------

  async eraseCandidate(actor: Actor, workspaceId: string, candidateId: string, reason: string): Promise<ErasureReport> {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, RECRUIT_SLUGS.candidates, AccessLevel.DELETE, 'You need delete permission to erase candidate data');
      return this.eraser.erase(tx, workspaceId, candidateId, await this.staffRef(tx, actor), reason || 'Erased by staff');
    });
  }

  async exportCandidate(actor: Actor, workspaceId: string, candidateId: string) {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE, 'You cannot export candidate data');
      const exists = await tx.query(`SELECT 1 FROM ats_candidates WHERE id = $1 AND workspace_id = $2 AND erased_at IS NULL`, [candidateId, workspaceId]);
      if (!exists[0]) throw new NotFoundError('Candidate', candidateId);
      const data = await exportWorkspaceCandidate(tx, workspaceId, candidateId);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'candidate', entityId: candidateId, action: 'data_exported' });
      return data;
    });
  }

  async requests(actor: Actor, workspaceId: string, status?: string): Promise<PrivacyRequestRow[]> {
    return this.sql.read(async (tx) => {
      await this.authorize(tx, actor, workspaceId, RECRUIT_SLUGS.settings, AccessLevel.READ, 'You cannot view privacy requests');
      return tx.query<PrivacyRequestRow>(
        `SELECT r.id, r.candidate_id AS "candidateId", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName",
                r.status, r.source, r.reason, r.decline_reason AS "declineReason", r.due_at AS "dueAt", r.requested_at AS "requestedAt",
                r.resolved_at AS "resolvedAt", NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS "resolvedByName",
                EXISTS (SELECT 1 FROM ats_applications a WHERE a.candidate_id = r.candidate_id AND a.status = 'hired') AS hired
           FROM ats_privacy_requests r
           JOIN ats_candidates c ON c.id = r.candidate_id
           LEFT JOIN core_users u ON u.id = r.resolved_by
          WHERE r.workspace_id = $1 AND ($2::text IS NULL OR r.status = $2)
          ORDER BY (r.status = 'pending') DESC, r.due_at, r.requested_at DESC
          LIMIT 200`,
        [workspaceId, status ?? null],
      );
    });
  }

  async completeRequest(actor: Actor, workspaceId: string, requestId: string): Promise<ErasureReport> {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, RECRUIT_SLUGS.candidates, AccessLevel.DELETE, 'You need delete permission to erase candidate data');
      const request = await this.pendingRequest(tx, workspaceId, requestId);
      const report = await this.eraser.erase(tx, workspaceId, request.candidateId, await this.staffRef(tx, actor), `Privacy request ${requestId}`);
      await tx.query(`UPDATE ats_privacy_requests SET resolved_by = $2 WHERE id = $1`, [requestId, actor.userId]);
      return report;
    });
  }

  /** Declining requires a stated legal basis, which is shown to the candidate. */
  async declineRequest(actor: Actor, workspaceId: string, requestId: string, reason: string) {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'You cannot decline privacy requests');
      const request = await this.pendingRequest(tx, workspaceId, requestId);
      await this.decline(tx, workspaceId, request, reason, { type: 'user', id: actor.userId });
      return { ok: true };
    });
  }

  async policy(actor: Actor, workspaceId: string): Promise<PrivacyPolicy> {
    return this.sql.read(async (tx) => {
      await this.authorize(tx, actor, workspaceId, RECRUIT_SLUGS.settings, AccessLevel.READ, 'You cannot view recruiting settings');
      return this.readPolicy(tx, workspaceId);
    });
  }

  async updatePolicy(actor: Actor, workspaceId: string, patch: Partial<PrivacyPolicy>): Promise<PrivacyPolicy> {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'You cannot change recruiting settings');
      const current = await this.readPolicy(tx, workspaceId);
      const next = { ...current, ...patch };
      await tx.query(
        `INSERT INTO ats_workspace_settings (workspace_id, candidate_retention_months, privacy_request_days, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (workspace_id) DO UPDATE SET candidate_retention_months = $2, privacy_request_days = $3, updated_by = $4, updated_at = now()`,
        [workspaceId, next.candidateRetentionMonths, next.privacyRequestDays, actor.userId],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'privacy_policy', entityId: null, action: 'updated', data: { ...next } });
      return next;
    });
  }

  // --- Candidate self-service -------------------------------------------------------------

  async exportAccount(accountId: string) {
    return this.sql.read((tx) => exportCandidateAccount(tx, accountId));
  }

  async myRequests(accountId: string) {
    return this.sql.read((tx) =>
      tx.query(
        `SELECT r.id, cp.name AS "company", r.status, r.requested_at AS "requestedAt", r.due_at AS "dueAt", r.resolved_at AS "resolvedAt", r.decline_reason AS "declineReason"
           FROM ats_privacy_requests r LEFT JOIN ats_company_profiles cp ON cp.workspace_id = r.workspace_id
          WHERE r.account_id = $1 ORDER BY r.requested_at DESC`,
        [accountId],
      ),
    );
  }

  /** Candidate asks one employer to erase its copy while keeping the careers account. */
  async requestErasure(accountId: string, applicationId: string, reason: string): Promise<{ id: string; dueAt: string; created: boolean }> {
    return this.sql.run(async (tx) => {
      const [link] = await tx.query<{ workspaceId: string; candidateId: string; days: number | null }>(
        `SELECT a.workspace_id AS "workspaceId", COALESCE(c.merged_into_id, c.id) AS "candidateId", s.privacy_request_days AS days
           FROM ats_applications a JOIN ats_candidates c ON c.id = a.candidate_id
           LEFT JOIN ats_workspace_settings s ON s.workspace_id = a.workspace_id
          WHERE a.id = $1 AND a.account_id = $2 AND c.erased_at IS NULL`,
        [applicationId, accountId],
      );
      if (!link) throw new NotFoundError('Application', applicationId);
      const created = await this.openRequest(tx, link.workspaceId, link.candidateId, accountId, reason || 'Candidate requested erasure', link.days);
      const [row] = await tx.query<{ id: string; dueAt: string }>(
        `SELECT id, due_at AS "dueAt" FROM ats_privacy_requests WHERE workspace_id = $1 AND candidate_id = $2 AND kind = 'erasure' AND status = 'pending'`,
        [link.workspaceId, link.candidateId],
      );
      return { id: row!.id, dueAt: row!.dueAt, created };
    });
  }

  /** Opens a pending erasure request; at most one is pending per candidate (partial unique index). */
  private async openRequest(tx: SqlExecutor, workspaceId: string, candidateId: string, accountId: string, reason: string, days: number | null): Promise<boolean> {
    const inserted = await tx.query(
      `INSERT INTO ats_privacy_requests (id, workspace_id, candidate_id, account_id, source, reason, due_at)
       VALUES ($1, $2, $3, $4, 'candidate', $5, $6)
       ON CONFLICT (workspace_id, candidate_id, kind) WHERE status = 'pending' DO NOTHING
       RETURNING id`,
      [randomUUID(), workspaceId, candidateId, accountId, reason.slice(0, 500), requestDueAt(days ?? DEFAULT_REQUEST_DAYS, new Date())],
    );
    return inserted.length > 0;
  }

  /**
   * Portal account deletion. Platform-held data goes immediately. Each employer is the
   * controller of its own copy, so it gets an erasure request with a deadline (default 30
   * days). Requests left unanswered are fulfilled automatically when due.
   */
  async deleteAccount(accountId: string): Promise<{ ok: true; requests: number }> {
    return this.sql.run(async (tx) => {
      const links = await tx.query<{ workspaceId: string; candidateId: string; days: number | null }>(
        `SELECT DISTINCT c.workspace_id AS "workspaceId", COALESCE(c.merged_into_id, c.id) AS "candidateId", s.privacy_request_days AS days
           FROM ats_candidates c
           LEFT JOIN ats_workspace_settings s ON s.workspace_id = c.workspace_id
          WHERE c.erased_at IS NULL
            AND (c.account_id = $1 OR c.id IN (SELECT candidate_id FROM ats_applications WHERE account_id = $1))`,
        [accountId],
      );
      let requests = 0;
      for (const link of links) {
        if (await this.openRequest(tx, link.workspaceId, link.candidateId, accountId, 'Candidate deleted their careers account', link.days)) requests += 1;
      }
      await tx.query(`UPDATE ats_applications SET status = 'withdrawn', withdrawn_at = COALESCE(withdrawn_at, now()) WHERE account_id = $1 AND status = 'active'`, [accountId]);
      const resumes = await tx.query<{ storageKey: string | null }>(
        `UPDATE ats_resumes SET deleted_at = COALESCE(deleted_at, now()), is_primary = false WHERE account_id = $1 AND candidate_id IS NULL RETURNING storage_key AS "storageKey"`,
        [accountId],
      );
      await this.purge.enqueue(tx, resumes.map((r) => r.storageKey).filter((k): k is string => Boolean(k)), 'candidate account deleted');
      await tx.query(
        `UPDATE ats_text_outbox SET status = CASE WHEN status IN ('pending','sending') THEN 'cancelled' ELSE status END,
                to_address = '+0', body = '[erased]', locked_until = NULL
          WHERE account_id = $1`,
        [accountId],
      );
      for (const table of ['ats_candidate_sessions', 'ats_candidate_tokens', 'ats_job_alerts', 'ats_saved_jobs', 'ats_candidate_phones', 'ats_candidate_profiles']) {
        await tx.query(`DELETE FROM ${table} WHERE account_id = $1`, [accountId]);
      }
      await tx.query(`DELETE FROM ats_candidate_notifications WHERE account_id = $1`, [accountId]);
      await tx.query(
        `UPDATE ats_candidate_accounts SET deleted_at = COALESCE(deleted_at, now()), email = 'deleted+' || id || '@invalid', password_hash = NULL,
                google_sub = NULL, linkedin_sub = NULL, first_name = 'Deleted', last_name = 'user', updated_at = now()
          WHERE id = $1`,
        [accountId],
      );
      return { ok: true as const, requests };
    });
  }

  /** Operational counters for System health (no authorization: the caller has already checked). */
  async stats(workspaceId: string): Promise<{ pending: number; dueSoon: number; overdue: number; purgeBacklog: number; purgeFailing: number }> {
    const [row] = await this.sql.read((tx) =>
      tx.query<{ pending: number; dueSoon: number; overdue: number; purgeBacklog: number; purgeFailing: number }>(
        `SELECT (SELECT count(*)::int FROM ats_privacy_requests WHERE workspace_id = $1 AND status = 'pending') AS pending,
                (SELECT count(*)::int FROM ats_privacy_requests WHERE workspace_id = $1 AND status = 'pending' AND due_at > now() AND due_at <= now() + interval '7 days') AS "dueSoon",
                (SELECT count(*)::int FROM ats_privacy_requests WHERE workspace_id = $1 AND status = 'pending' AND due_at < now() - interval '1 hour') AS overdue,
                (SELECT count(*)::int FROM ats_storage_purge) AS "purgeBacklog",
                (SELECT count(*)::int FROM ats_storage_purge WHERE attempts >= 3) AS "purgeFailing"`,
        [workspaceId],
      ),
    );
    return row!;
  }

  // --- Background -------------------------------------------------------------------------

  /** Fulfils due requests, applies retention policies and collects orphaned files. */
  async tick(now = new Date()): Promise<{ fulfilled: number; declined: number; retained: number; purged: number }> {
    const result = { fulfilled: 0, declined: 0, retained: 0, purged: 0 };
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string; candidateId: string }>(
        `SELECT id, workspace_id AS "workspaceId", candidate_id AS "candidateId" FROM ats_privacy_requests WHERE status = 'pending' AND due_at <= $1 ORDER BY due_at LIMIT 20`,
        [now],
      ),
    );
    for (const request of due) {
      const outcome = await this.fulfil(request, `Privacy request ${request.id} reached its deadline`);
      if (outcome === 'erased') result.fulfilled += 1;
      else if (outcome === 'declined') result.declined += 1;
    }

    const policies = await this.sql.read((tx) =>
      tx.query<{ workspaceId: string; months: number }>(`SELECT workspace_id AS "workspaceId", candidate_retention_months AS months FROM ats_workspace_settings WHERE candidate_retention_months IS NOT NULL`),
    );
    for (const policy of policies) {
      const stale = await this.sql.read((tx) =>
        tx.query<{ id: string }>(
          `SELECT c.id FROM ats_candidates c
            WHERE c.workspace_id = $1 AND c.erased_at IS NULL AND c.merged_into_id IS NULL
              AND c.updated_at < $2
              AND NOT EXISTS (SELECT 1 FROM ats_applications a WHERE a.candidate_id = c.id AND (a.status = 'hired' OR a.last_activity_at >= $2))
              AND NOT EXISTS (SELECT 1 FROM ats_interviews i WHERE i.candidate_id = c.id AND i.starts_at >= $2)
            ORDER BY c.updated_at LIMIT 25`,
          [policy.workspaceId, retentionCutoff(policy.months, now)],
        ),
      );
      for (const candidate of stale) {
        const ok = await this.sql
          .run(async (tx) => {
            await tx.query(
              `INSERT INTO ats_privacy_requests (id, workspace_id, candidate_id, source, reason, due_at)
               VALUES ($1, $2, $3, 'retention', $4, now())
               ON CONFLICT (workspace_id, candidate_id, kind) WHERE status = 'pending' DO NOTHING`,
              [randomUUID(), policy.workspaceId, candidate.id, `No activity for ${policy.months} months (retention policy)`],
            );
            await this.eraser.erase(tx, policy.workspaceId, candidate.id, { type: 'system', id: null, name: 'Retention policy' }, `Retention policy (${policy.months} months)`);
            return true;
          })
          .catch((error: unknown) => {
            this.logger.warn({ err: message(error), candidateId: candidate.id }, 'recruit: retention erasure failed');
            return false;
          });
        if (ok) result.retained += 1;
      }
    }

    result.purged = (await this.purge.drain()).purged;
    return result;
  }

  private async fulfil(request: { id: string; workspaceId: string; candidateId: string }, reason: string): Promise<'erased' | 'declined' | 'failed'> {
    try {
      await this.sql.run((tx) => this.eraser.erase(tx, request.workspaceId, request.candidateId, { type: 'system', id: null, name: 'Privacy deadline' }, reason));
      return 'erased';
    } catch (error) {
      if (error instanceof AppError && error.code === 'CANDIDATE_HIRED') {
        await this.sql.run(async (tx) => {
          const pending = await this.pendingRequest(tx, request.workspaceId, request.id).catch(() => null);
          if (pending) await this.decline(tx, request.workspaceId, pending, 'The candidate was hired; their data is retained as part of the employee record under HR retention rules.', { type: 'system', id: null });
        });
        return 'declined';
      }
      this.logger.error({ err: message(error), requestId: request.id }, 'recruit: privacy request fulfilment failed');
      return 'failed';
    }
  }

  private async decline(tx: SqlExecutor, workspaceId: string, request: { id: string; candidateId: string; accountId: string | null }, reason: string, by: ActorRef) {
    const text = reason.trim();
    if (text.length < 10) throw new AppError('DECLINE_REASON_REQUIRED', 'Explain the legal basis for keeping the data (at least 10 characters)', 422);
    await tx.query(`UPDATE ats_privacy_requests SET status = 'declined', decline_reason = $2, resolved_at = now(), resolved_by = $3 WHERE id = $1`, [request.id, text.slice(0, 1000), by.type === 'user' ? by.id : null]);
    await audit(tx, { workspaceId, actor: by, entity: 'privacy_request', entityId: request.id, action: 'declined', data: { candidateId: request.candidateId } });
    if (request.accountId) {
      await tx.query(
        `INSERT INTO ats_candidate_notifications (id, account_id, workspace_id, kind, title, body)
         SELECT $1, a.id, $3, 'privacy', 'Data erasure request declined', $4 FROM ats_candidate_accounts a WHERE a.id = $2 AND a.deleted_at IS NULL`,
        [randomUUID(), request.accountId, workspaceId, text.slice(0, 1000)],
      );
    }
  }

  private async pendingRequest(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; candidateId: string; accountId: string | null; status: string }>(
      `SELECT id, candidate_id AS "candidateId", account_id AS "accountId", status FROM ats_privacy_requests WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Privacy request', id);
    if (row.status !== 'pending') throw new ConflictError('REQUEST_CLOSED', 'This request has already been resolved', { status: row.status });
    return row;
  }

  private async readPolicy(tx: SqlExecutor, workspaceId: string): Promise<PrivacyPolicy> {
    const [row] = await tx.query<{ months: number | null; days: number | null }>(
      `SELECT candidate_retention_months AS months, privacy_request_days AS days FROM ats_workspace_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    return { candidateRetentionMonths: row?.months ?? null, privacyRequestDays: row?.days ?? DEFAULT_REQUEST_DAYS };
  }

  private async staffRef(tx: SqlExecutor, actor: Actor): Promise<ActorRef> {
    return { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) };
  }

  private async authorize(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string, level: number, messageText: string) {
    const scope = await this.access.scope(tx, actor, workspaceId, slug);
    this.access.require(scope, slug, level, messageText);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
