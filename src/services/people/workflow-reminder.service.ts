import type { WorkflowKind } from '../../dtos/people/workflow.schema.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { WorkflowRepository } from '../../repositories/people/workflow.repository.js';
import { WorkflowTaskRepository } from '../../repositories/people/workflow-task.repository.js';
import type { PeopleNotifier } from './people-notifier.js';
import { detailUrl, kindLabel, mineUrl, slugFor } from './workflow-common.js';

export type ReminderSummary = {
  workflowsFlaggedOverdue: number;
  tasksReminded: number;
  notificationsSent: number;
};

/**
 * Ports `OnboardingNotificationService.checkOverdueOnboardings` + `sendDailyReminders`
 * for both kinds. Not scheduled here: the future `HrScheduler` should call
 * `sendDueReminders(workspaceId)` for every workspace once a day (it is idempotent
 * within a day: each task is pinged at most once per ~20 hours).
 */
export class WorkflowReminderService {
  private readonly workflows = new WorkflowRepository();
  private readonly tasks = new WorkflowTaskRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly notifier: PeopleNotifier,
  ) {}

  async sendDueReminders(workspaceId: string): Promise<ReminderSummary> {
    return this.sql.run(async (tx) => {
      let sent = 0;
      const summary: ReminderSummary = { workflowsFlaggedOverdue: 0, tasksReminded: 0, notificationsSent: 0 };
      const hrByKind = new Map<WorkflowKind, string[]>();
      const hr = async (kind: WorkflowKind) => {
        const cached = hrByKind.get(kind);
        if (cached) return cached;
        const found = await this.notifier.hrRecipients(tx, workspaceId, slugFor(kind));
        hrByKind.set(kind, found);
        return found;
      };

      // 1. Flag late processes once, and tell HR + the employee.
      for (const row of await this.tasks.overdueWorkflows(tx, workspaceId)) {
        const kind = row.kind as WorkflowKind;
        await this.workflows.setStatus(tx, row.id, 'overdue');
        summary.workflowsFlaggedOverdue += 1;
        const recipients = [...(await hr(kind)), ...(row.employeeUserId ? [row.employeeUserId] : [])];
        await this.notifier.notifyMany(tx, recipients, {
          workspaceId,
          kind: `${kind}.overdue`,
          title: `${kindLabel(kind)} overdue`,
          body: `${row.employeeName}'s ${kind} is past its due date.`,
          actionUrl: detailUrl(row.organizationId, workspaceId, kind, row.id),
          metadata: { workflowId: row.id },
        });
        sent += new Set(recipients).size;
      }

      // 2. Task reminders: due within a day or overdue, once per day per task.
      const reminded: string[] = [];
      for (const candidate of await this.tasks.reminderCandidates(tx, workspaceId)) {
        const kind = candidate.kind as WorkflowKind;
        let recipients: string[];
        let url = detailUrl(candidate.organizationId, workspaceId, kind, candidate.workflowId);
        if (candidate.assigneeUserId) recipients = [candidate.assigneeUserId];
        else if (candidate.assigneeRole === 'employee' && candidate.employeeUserId) {
          recipients = [candidate.employeeUserId];
          url = mineUrl(candidate.organizationId, workspaceId, kind);
        } else if (candidate.assigneeRole === 'manager' && candidate.managerUserId) recipients = [candidate.managerUserId];
        else if (candidate.assigneeRole === 'employee' || candidate.assigneeRole === 'manager') recipients = [];
        else recipients = await hr(kind);
        if (recipients.length === 0) continue;
        await this.notifier.notifyMany(tx, recipients, {
          workspaceId,
          kind: `${kind}.task_due`,
          title: candidate.overdue ? 'Task overdue' : 'Task due soon',
          body: `"${candidate.taskName}" for ${candidate.employeeName} ${candidate.overdue ? 'was due' : 'is due'} ${candidate.dueDate}.`,
          actionUrl: url,
          metadata: { workflowId: candidate.workflowId, taskId: candidate.taskId },
        });
        sent += recipients.length;
        reminded.push(candidate.taskId);
      }
      await this.tasks.markReminded(tx, reminded);
      summary.tasksReminded = reminded.length;
      summary.notificationsSent = sent;
      return summary;
    });
  }
}
