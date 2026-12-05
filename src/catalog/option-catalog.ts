export const OPTION_KINDS = [
  'status',
  'priority',
  'health',
  'department',
  'designation',
  'currency',
  'task_type',
] as const;

export type OptionKind = (typeof OPTION_KINDS)[number];

export const OPTION_NAV_SLUG: Record<OptionKind, string> = {
  status: 'settings.statuses',
  priority: 'settings.priorities',
  health: 'settings.health',
  department: 'settings.departments',
  designation: 'settings.designations',
  currency: 'settings.currencies',
  task_type: 'settings.task-types',
};

export type OptionDefault = {
  readonly kind: OptionKind;
  readonly name: string;
  readonly code: string;
  readonly position: number;
  readonly symbol?: string;
  readonly color?: string;
};

export const OPTION_DEFAULTS: readonly OptionDefault[] = [
  { kind: 'status', name: 'Planned', code: 'planned', position: 10, color: '#64748b' },
  { kind: 'status', name: 'Active', code: 'active', position: 20, color: '#2563eb' },
  { kind: 'status', name: 'On hold', code: 'on_hold', position: 30, color: '#d97706' },
  { kind: 'status', name: 'Completed', code: 'completed', position: 40, color: '#16a34a' },
  { kind: 'status', name: 'Archived', code: 'archived', position: 50, color: '#94a3b8' },
  { kind: 'priority', name: 'Low', code: 'low', position: 10, color: '#64748b' },
  { kind: 'priority', name: 'Medium', code: 'medium', position: 20, color: '#2563eb' },
  { kind: 'priority', name: 'High', code: 'high', position: 30, color: '#ea580c' },
  { kind: 'priority', name: 'Urgent', code: 'urgent', position: 40, color: '#dc2626' },
  { kind: 'health', name: 'On track', code: 'on_track', position: 10, color: '#16a34a' },
  { kind: 'health', name: 'At risk', code: 'at_risk', position: 20, color: '#d97706' },
  { kind: 'health', name: 'Off track', code: 'off_track', position: 30, color: '#dc2626' },
  { kind: 'department', name: 'General', code: 'general', position: 10 },
  { kind: 'department', name: 'Engineering', code: 'engineering', position: 20 },
  { kind: 'department', name: 'Product', code: 'product', position: 30 },
  { kind: 'department', name: 'Operations', code: 'operations', position: 40 },
  { kind: 'department', name: 'Finance', code: 'finance', position: 50 },
  { kind: 'designation', name: 'Owner', code: 'owner', position: 10 },
  { kind: 'designation', name: 'Manager', code: 'manager', position: 20 },
  { kind: 'designation', name: 'Member', code: 'member', position: 30 },
  { kind: 'designation', name: 'Contributor', code: 'contributor', position: 40 },
  { kind: 'currency', name: 'US Dollar', code: 'USD', position: 10, symbol: '$' },
  { kind: 'currency', name: 'Euro', code: 'EUR', position: 20, symbol: '€' },
  { kind: 'currency', name: 'British Pound', code: 'GBP', position: 30, symbol: '£' },
  { kind: 'currency', name: 'Indian Rupee', code: 'INR', position: 40, symbol: '₹' },
  { kind: 'task_type', name: 'Task', code: 'task', position: 10, color: '#2563eb' },
  { kind: 'task_type', name: 'Bug', code: 'bug', position: 20, color: '#dc2626' },
  { kind: 'task_type', name: 'Milestone', code: 'milestone', position: 30, color: '#7c3aed' },
  { kind: 'task_type', name: 'Improvement', code: 'improvement', position: 40, color: '#16a34a' },
];

export function isOptionKind(value: string): value is OptionKind {
  return (OPTION_KINDS as readonly string[]).includes(value);
}
