import { randomUUID } from 'node:crypto';

import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';

export type EmployeeLinkInput = {
  organizationId: string;
  workspaceId: string;
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  jobTitle: string;
  /** `pending` keeps the person in onboarding; `active` is for people already working (owners, backfill). */
  status: 'pending' | 'active';
  createdBy: string;
};

/**
 * Keeps `core_users` and `peo_employees` joined. Every account that joins a
 * workspace gets exactly one employee row there, so HR, leave, payroll and the
 * directory all see the same person the login belongs to.
 */
export class EmployeeLinkService {
  constructor(private readonly sql: UnitOfWork) {}

  /** Returns the employee id, creating or attaching the row when needed. Never duplicates. */
  async ensure(input: EmployeeLinkInput): Promise<string> {
    return this.sql.run(async (tx) => {
      const [byUser] = await tx.query<{ id: string }>(
        `SELECT id FROM peo_employees WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
        [input.workspaceId, input.userId],
      );
      if (byUser) return byUser.id;

      // HR may have added the person by email before the login existed: attach, don't duplicate.
      const [byEmail] = await tx.query<{ id: string }>(
        `SELECT id FROM peo_employees
          WHERE workspace_id = $1 AND lower(email) = lower($2) AND user_id IS NULL AND deleted_at IS NULL`,
        [input.workspaceId, input.email],
      );
      if (byEmail) {
        await tx.query(`UPDATE peo_employees SET user_id = $2, updated_at = now() WHERE id = $1`, [
          byEmail.id,
          input.userId,
        ]);
        return byEmail.id;
      }

      const id = randomUUID();
      await tx.query(
        `INSERT INTO peo_employees
           (id, organization_id, workspace_id, user_id, first_name, last_name, email, job_title, status, join_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, lower($7), $8, $9, CURRENT_DATE, $10)`,
        [
          id,
          input.organizationId,
          input.workspaceId,
          input.userId,
          input.firstName,
          input.lastName,
          input.email,
          input.jobTitle,
          input.status,
          input.createdBy,
        ],
      );
      return id;
    });
  }

  /** The invitee types their real name when they accept; the placeholder name follows. */
  async renameFromUser(userId: string, firstName: string, lastName: string): Promise<void> {
    await this.sql.run((tx) =>
      tx.query(
        `UPDATE peo_employees SET first_name = $2, last_name = $3, updated_at = now()
          WHERE user_id = $1 AND deleted_at IS NULL`,
        [userId, firstName, lastName],
      ),
    );
  }

  /**
   * Startup repair for memberships created before linking existed. These people are
   * already working, so their rows are `active` and they are not sent through onboarding.
   */
  async backfillMembers(): Promise<number> {
    return this.sql.run(async (tx) => {
      const rows = await tx.query<{ id: string }>(
        `INSERT INTO peo_employees
           (id, organization_id, workspace_id, user_id, first_name, last_name, email, job_title, status, join_date, created_by)
         SELECT gen_random_uuid(), w.organization_id, m.workspace_id, u.id, u.first_name, u.last_name, lower(u.email),
                'Team member', 'active', CURRENT_DATE, u.id
           FROM core_members m
           JOIN core_workspaces w ON w.id = m.workspace_id AND w.deleted_at IS NULL
           JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
          WHERE m.deleted_at IS NULL
            AND NOT EXISTS (
                  SELECT 1 FROM peo_employees e
                   WHERE e.workspace_id = m.workspace_id AND e.deleted_at IS NULL
                     AND (e.user_id = u.id OR lower(e.email) = lower(u.email)))
         ON CONFLICT DO NOTHING
         RETURNING id`,
      );
      // Email-matched rows that HR created without a login get attached to it.
      await tx.query(
        `UPDATE peo_employees e SET user_id = u.id, updated_at = now()
           FROM core_users u, core_members m
          WHERE e.user_id IS NULL AND e.deleted_at IS NULL
            AND lower(e.email) = lower(u.email) AND u.deleted_at IS NULL
            AND m.user_id = u.id AND m.workspace_id = e.workspace_id
            AND NOT EXISTS (SELECT 1 FROM peo_employees o WHERE o.workspace_id = e.workspace_id AND o.user_id = u.id AND o.deleted_at IS NULL)`,
      );
      return rows.length;
    });
  }

  /** Pending employees stay inside onboarding. Owners and admins are never held back. */
  async onboardingHold(userId: string, workspaceId: string): Promise<boolean> {
    return this.sql.read(async (tx) => {
      const [row] = await tx.query<{ status: string }>(
        `SELECT status FROM peo_employees WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
        [workspaceId, userId],
      );
      return row?.status === 'pending';
    });
  }
}
