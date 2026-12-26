import type { SqlExecutor } from '../../platform/sql/sql-session.js';

/**
 * Domain events inside the People module. Emitters (policies, learning, employees, the HR suite)
 * publish facts; listeners (linked workflow tasks, auto-assignment, the audit trail) react in the
 * same transaction, so a rolled-back change never leaves a half-applied reaction behind.
 */
export type PeopleEvent =
  | { type: 'employee.created'; workspaceId: string; employeeId: string; actorUserId: string }
  | {
      type: 'employee.updated';
      workspaceId: string;
      employeeId: string;
      actorUserId: string;
      changes: Record<string, { from: unknown; to: unknown }>;
    }
  | { type: 'policy.acknowledged'; workspaceId: string; employeeId: string; actorUserId: string; policyId: string }
  | { type: 'course.completed'; workspaceId: string; employeeId: string; actorUserId: string; courseId: string }
  | { type: 'exit_interview.completed'; workspaceId: string; employeeId: string; actorUserId: string; interviewId: string }
  | { type: 'settlement.paid'; workspaceId: string; employeeId: string; actorUserId: string; settlementId: string };

export type PeopleEventListener = {
  readonly name: string;
  handle(tx: SqlExecutor, event: PeopleEvent): Promise<void>;
};

class PeopleEventBus {
  private readonly listeners: PeopleEventListener[] = [];

  subscribe(listener: PeopleEventListener): void {
    if (!this.listeners.some((l) => l.name === listener.name)) this.listeners.push(listener);
  }

  async emit(tx: SqlExecutor, event: PeopleEvent): Promise<void> {
    for (const listener of this.listeners) await listener.handle(tx, event);
  }
}

export const peopleEvents = new PeopleEventBus();
