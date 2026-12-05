import { ValidationError } from '../errors/validation-error.js';
import type { SettingsProfile } from './workspace-settings.types.js';

export function assertTaskStatusTransition(input: {
  profile: SettingsProfile;
  fromStatusCode: string;
  toStatusCode: string;
  assigneeId: string | null;
  transitionNote: string | null;
}): void {
  if (!input.profile.customization.workflowAutomationEnabled) {
    return;
  }
  if (input.fromStatusCode === input.toStatusCode) {
    return;
  }

  const rules = input.profile.customization.workflowRules.filter(
    (rule) =>
      rule.fromStatus.toLowerCase() === input.fromStatusCode.toLowerCase() &&
      rule.toStatus.toLowerCase() === input.toStatusCode.toLowerCase(),
  );

  if (rules.length === 0) {
    return;
  }

  for (const rule of rules) {
    if (rule.requireAssignee && input.assigneeId === null) {
      throw new ValidationError({
        statusId: 'An assignee is required before this status change',
      });
    }
    if (rule.requireComment && (input.transitionNote === null || input.transitionNote.trim().length === 0)) {
      throw new ValidationError({
        transitionNote: 'A comment is required for this status transition',
      });
    }
  }
}
