import { approvalSources, sqlSource } from '../services/people/approvals.service.js';
import { peopleEvents } from '../services/people/people-events.js';
import type { WorkflowTaskService } from '../services/people/workflow-task.service.js';
import type { GrowthHrService } from './growth.service.js';
import { HR_SLUGS, recordAudit } from './kit.js';

/** Inbox sources for the HR suite: profile changes, loans, travel and final settlements. */
export function registerHrApprovalSources(): void {
  approvalSources.register(
    sqlSource({
      key: 'profile_change',
      label: 'Profile change',
      slug: HR_SLUGS.changeRequests,
      hrOnly: true,
      select: `r.id, 'Profile change · ' || (SELECT string_agg(k, ', ') FROM jsonb_object_keys(r.changes) k) AS title,
               r.reason AS detail, r.created_at AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_profile_change_requests r JOIN peo_employees e ON e.id = r.employee_id AND e.deleted_at IS NULL`,
      where: `r.workspace_id = $1 AND r.status = 'pending'`,
      href: () => '/people/change-requests',
      approve: (r) => ({ path: `hr/change-requests/${r.id}/approve`, noteField: 'note', noteRequired: false }),
      reject: (r) => ({ path: `hr/change-requests/${r.id}/reject`, noteField: 'reason', noteRequired: true }),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'loan',
      label: 'Loan / advance',
      slug: HR_SLUGS.loans,
      hrOnly: true,
      select: `l.id, initcap(l.kind) || ' · ' || l.currency || ' ' || to_char(l.principal, 'FM999,999,990.00') || ' / ' || l.installments || ' mo' AS title,
               l.purpose AS detail, l.created_at AS "requestedAt", to_char(l.start_month, 'YYYY-MM-DD') AS "dueDate", NULL AS ref`,
      from: `peo_loans l JOIN peo_employees e ON e.id = l.employee_id AND e.deleted_at IS NULL`,
      where: `l.workspace_id = $1 AND l.status = 'pending'`,
      href: () => '/people/loans',
      approve: (r) => ({ path: `hr/loans/${r.id}/approve`, noteField: 'note', noteRequired: false }),
      reject: (r) => ({ path: `hr/loans/${r.id}/reject`, noteField: 'reason', noteRequired: true }),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'travel',
      label: 'Travel',
      slug: HR_SLUGS.travel,
      select: `t.id, t.origin || ' → ' || t.destination AS title,
               to_char(t.depart_on, 'YYYY-MM-DD') || ' → ' || to_char(t.return_on, 'YYYY-MM-DD') || ' · ' || t.currency || ' ' ||
               to_char(t.estimated_cost, 'FM999,999,990.00') || ' · ' || t.purpose AS detail,
               t.created_at AS "requestedAt", to_char(t.depart_on, 'YYYY-MM-DD') AS "dueDate", NULL AS ref`,
      from: `peo_travel_requests t JOIN peo_employees e ON e.id = t.employee_id AND e.deleted_at IS NULL`,
      where: `t.workspace_id = $1 AND t.status = 'pending'`,
      href: () => '/people/travel',
      approve: (r) => ({ path: `hr/travel/${r.id}/approve`, noteField: 'note', noteRequired: false }),
      reject: (r) => ({ path: `hr/travel/${r.id}/reject`, noteField: 'reason', noteRequired: true }),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'settlement',
      label: 'Final settlement',
      slug: HR_SLUGS.settlements,
      hrOnly: true,
      select: `s.id, 'Final settlement · ' || s.currency || ' ' || to_char(s.net_amount, 'FM999,999,990.00') AS title,
               coalesce('Last day ' || to_char(s.last_working_day, 'YYYY-MM-DD'), NULL) AS detail,
               s.submitted_at AS "requestedAt", to_char(s.last_working_day, 'YYYY-MM-DD') AS "dueDate", NULL AS ref`,
      from: `peo_settlements s JOIN peo_employees e ON e.id = s.employee_id AND e.deleted_at IS NULL`,
      where: `s.workspace_id = $1 AND s.status = 'submitted'`,
      href: (r) => `/people/settlements/${r.id}`,
      approve: (r) => ({ path: `hr/settlements/${r.id}/approve`, noteField: 'note', noteRequired: false }),
      reject: (r) => ({ path: `hr/settlements/${r.id}/reject`, noteField: 'reason', noteRequired: true }),
    }),
  );
}

/**
 * Reactions to People events: the audit trail, workflow tasks that complete themselves, and
 * auto-assigned policies / courses for new hires.
 */
export function registerHrListeners(deps: { tasks: WorkflowTaskService; growth: GrowthHrService }): void {
  peopleEvents.subscribe({
    name: 'hr.audit',
    async handle(tx, event) {
      if (event.type === 'employee.created') {
        await recordAudit(tx, { workspaceId: event.workspaceId, employeeId: event.employeeId, actorUserId: event.actorUserId, action: 'employee.created', entity: 'employee', entityId: event.employeeId, summary: 'Employee record created' });
      } else if (event.type === 'employee.updated') {
        await recordAudit(tx, {
          workspaceId: event.workspaceId,
          employeeId: event.employeeId,
          actorUserId: event.actorUserId,
          action: 'employee.updated',
          entity: 'employee',
          entityId: event.employeeId,
          summary: `Changed ${Object.keys(event.changes).join(', ')}`,
          changes: event.changes,
        });
      }
    },
  });

  peopleEvents.subscribe({
    name: 'hr.linked-tasks',
    async handle(tx, event) {
      const base = { workspaceId: event.workspaceId, employeeId: event.employeeId, actorUserId: event.actorUserId };
      switch (event.type) {
        case 'policy.acknowledged': {
          await deps.tasks.completeSatisfied(tx, {
            ...base,
            taskType: 'policy_acknowledgment',
            link: { kind: 'policy', id: event.policyId },
            includeUnlinked: false,
            note: 'Completed automatically: the policy was acknowledged.',
          });
          // Unlinked acknowledgement tasks mean "every policy that needs acknowledging".
          const [left] = await tx.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM peo_policies p
              WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND p.status = 'published' AND p.requires_ack
                AND NOT EXISTS (SELECT 1 FROM peo_policy_acknowledgements k WHERE k.policy_id = p.id AND k.employee_id = $2)`,
            [event.workspaceId, event.employeeId],
          );
          if ((left?.n ?? 0) === 0) {
            await deps.tasks.completeSatisfied(tx, {
              ...base,
              taskType: 'policy_acknowledgment',
              link: null,
              includeUnlinked: true,
              note: 'Completed automatically: every required policy is acknowledged.',
            });
          }
          return;
        }
        case 'course.completed':
          await deps.tasks.completeSatisfied(tx, {
            ...base,
            taskType: 'training',
            link: { kind: 'course', id: event.courseId },
            includeUnlinked: false,
            note: 'Completed automatically: the course was completed.',
          });
          return;
        case 'exit_interview.completed':
          await deps.tasks.completeSatisfied(tx, {
            ...base,
            taskType: 'exit_interview',
            link: null,
            includeUnlinked: true,
            note: 'Completed automatically: the exit interview was recorded.',
          });
          return;
        case 'settlement.paid':
          await deps.tasks.completeSatisfied(tx, {
            ...base,
            taskType: 'final_payment',
            link: null,
            includeUnlinked: true,
            note: 'Completed automatically: the final settlement was paid.',
          });
          return;
        default:
          return;
      }
    },
  });

  peopleEvents.subscribe({
    name: 'hr.auto-assign',
    async handle(tx, event) {
      if (event.type === 'employee.created') await deps.growth.applyOnHire(tx, event.workspaceId, event.employeeId);
    },
  });
}
