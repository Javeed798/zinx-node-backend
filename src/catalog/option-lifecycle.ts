export const OPTION_LIFECYCLE_STATUSES = ['active', 'inactive', 'pending'] as const;

export type OptionLifecycleStatus = (typeof OPTION_LIFECYCLE_STATUSES)[number];

export function isOptionLifecycleStatus(value: string): value is OptionLifecycleStatus {
  return (OPTION_LIFECYCLE_STATUSES as readonly string[]).includes(value);
}

export function lifecycleAppliesToKind(kind: string): boolean {
  return kind === 'department' || kind === 'designation';
}
