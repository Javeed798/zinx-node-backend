import { orm } from '../database/orm.js';
import {
  AutomationEvalCaseRecord,
  AutomationEvalDatasetRecord,
  AutomationEvalRunRecord,
  AutomationRunJobRecord,
  AutomationWaitTokenRecord,
} from '../persistence/automation-scale.records.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type RunJobRow = {
  id: string;
  workspaceId: string;
  workflowId: string;
  executionId: string;
  status: string;
  attempts: number;
  lastError: string | null;
  claimedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  workflowName?: string;
};

export class AutomationScaleRepository {
  async listDatasets(workspaceId: string, workflowId: string) {
    return orm().find(AutomationEvalDatasetRecord, {
      where: { workspaceId, workflowId },
      order: { updatedAt: 'DESC' },
    });
  }

  async findDataset(workspaceId: string, id: string) {
    return orm().findOne(AutomationEvalDatasetRecord, { where: { workspaceId, id } });
  }

  async insertDataset(row: AutomationEvalDatasetRecord) {
    await orm().insert(AutomationEvalDatasetRecord, row);
  }

  async deleteDataset(workspaceId: string, id: string) {
    await orm().delete(AutomationEvalDatasetRecord, { workspaceId, id });
  }

  async listCases(datasetId: string) {
    return orm().find(AutomationEvalCaseRecord, { where: { datasetId }, order: { createdAt: 'ASC' } });
  }

  async insertCase(row: AutomationEvalCaseRecord) {
    await orm().insert(AutomationEvalCaseRecord, row);
  }

  async deleteCase(id: string) {
    await orm().delete(AutomationEvalCaseRecord, { id });
  }

  async findCase(id: string) {
    return orm().findOne(AutomationEvalCaseRecord, { where: { id } });
  }

  async insertEvalRun(row: AutomationEvalRunRecord) {
    await orm().insert(AutomationEvalRunRecord, row);
  }

  async finishEvalRun(
    id: string,
    patch: { status: string; passed: number; failed: number; results: unknown[] },
  ) {
    await orm().update(AutomationEvalRunRecord, { id }, {
      status: patch.status,
      passed: patch.passed,
      failed: patch.failed,
      results: patch.results as object[],
      finishedAt: new Date(),
    });
  }

  async listEvalRuns(workspaceId: string, workflowId: string) {
    return orm().find(AutomationEvalRunRecord, {
      where: { workspaceId, workflowId },
      order: { startedAt: 'DESC' },
      take: 50,
    });
  }

  async insertJob(row: AutomationRunJobRecord) {
    await orm().insert(AutomationRunJobRecord, row);
  }

  /** Claims the next queued job. SQL is used here because SKIP LOCKED has no ORM equivalent. */
  async claimNextJob(sql: SqlExecutor): Promise<RunJobRow | null> {
    const rows = await sql.query<RunJobRow>(
      `UPDATE automation_run_jobs
          SET status = 'running', claimed_at = now(), attempts = attempts + 1
        WHERE id = (
          SELECT id FROM automation_run_jobs
           WHERE status = 'queued'
           ORDER BY created_at
           FOR UPDATE SKIP LOCKED
           LIMIT 1
        )
        RETURNING id, workspace_id AS "workspaceId", workflow_id AS "workflowId",
                  execution_id AS "executionId", status, attempts, last_error AS "lastError",
                  claimed_at AS "claimedAt", finished_at AS "finishedAt", created_at AS "createdAt"`,
    );
    return rows[0] ?? null;
  }

  async finishJob(sql: SqlExecutor, id: string, status: 'success' | 'error' | 'queued', lastError: string | null) {
    await sql.query(
      `UPDATE automation_run_jobs
          SET status = $2,
              last_error = $3,
              finished_at = CASE WHEN $2 = 'queued' THEN NULL ELSE now() END,
              claimed_at = CASE WHEN $2 = 'queued' THEN NULL ELSE claimed_at END
        WHERE id = $1`,
      [id, status, lastError],
    );
  }

  async insertWaitToken(row: AutomationWaitTokenRecord) {
    await orm().insert(AutomationWaitTokenRecord, row);
  }

  async findWaitToken(tokenHash: string) {
    return orm().findOne(AutomationWaitTokenRecord, { where: { tokenHash } });
  }

  async consumeWaitToken(sql: SqlExecutor, tokenHash: string): Promise<boolean> {
    const rows = await sql.query<{ token_hash: string }>(
      `UPDATE automation_wait_tokens
          SET consumed_at = now()
        WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
        RETURNING token_hash`,
      [tokenHash],
    );
    return rows.length > 0;
  }
}
