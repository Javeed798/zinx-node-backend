import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../platform/sql/sql-session.js';

export class AutomationEventSubscriptionRepository {
  async replaceForWorkflow(
    sql: SqlExecutor,
    workspaceId: string,
    workflowId: string,
    eventKeys: string[],
  ): Promise<void> {
    await sql.query(`DELETE FROM automation_event_subscriptions WHERE workflow_id = $1`, [workflowId]);
    for (const eventKey of eventKeys) {
      await sql.query(
        `INSERT INTO automation_event_subscriptions (id, workspace_id, workflow_id, event_key) VALUES ($1, $2, $3, $4)`,
        [randomUUID(), workspaceId, workflowId, eventKey],
      );
    }
  }

  async deleteForWorkflow(sql: SqlExecutor, workflowId: string): Promise<void> {
    await sql.query(`DELETE FROM automation_event_subscriptions WHERE workflow_id = $1`, [workflowId]);
  }

  async listWorkflowsForEvent(
    sql: SqlExecutor,
    workspaceId: string,
    eventKey: string,
  ): Promise<{ workflowId: string; createdBy: string | null }[]> {
    return sql.query<{ workflowId: string; createdBy: string | null }>(
      `SELECT s.workflow_id AS "workflowId", w.created_by AS "createdBy"
         FROM automation_event_subscriptions s
         JOIN automation_workflows w ON w.id = s.workflow_id
        WHERE s.workspace_id = $1
          AND s.event_key = $2
          AND w.status = 'active'
          AND w.deleted_at IS NULL`,
      [workspaceId, eventKey],
    );
  }
}
