import { AuthorizationError } from '../../errors/authorization-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type {
  EntitlementRow,
  Frequency,
  LeaveEmployee,
  LeaveTypeRow,
  PolicyRow,
} from '../../repositories/people/leave-config.repository.js';
import { LeaveConfigRepository } from '../../repositories/people/leave-config.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess, PeopleScope } from './people-access.js';

export const LEAVE_SLUG = 'people.leave';

// ---------------------------------------------------------------------------
// Dates: everything is a `YYYY-MM-DD` string and arithmetic runs in UTC.
// ---------------------------------------------------------------------------

export function todayIso(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function toUtc(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

export function addDays(day: string, amount: number): string {
  const date = toUtc(day);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

export function diffDays(from: string, to: string): number {
  return Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / 86_400_000);
}

export function weekday(day: string): number {
  return toUtc(day).getUTCDay();
}

export function yearOf(day: string): number {
  return Number(day.slice(0, 4));
}

export function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let cursor = from; cursor <= to && days.length < 800; cursor = addDays(cursor, 1)) days.push(cursor);
  return days;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

// ---------------------------------------------------------------------------
// Working-day computation: skips weekends and public/company holidays unless
// the leave type says it counts them (e.g. maternity leave).
// ---------------------------------------------------------------------------

export type DayCount = {
  days: number;
  countedDates: string[];
  skippedWeekends: string[];
  skippedHolidays: string[];
};

export function countLeaveDays(input: {
  startDate: string;
  endDate: string;
  dayPart: 'full' | 'first_half' | 'second_half';
  weekendDays: readonly number[];
  holidays: ReadonlySet<string>;
  countWeekends: boolean;
  countHolidays: boolean;
}): DayCount {
  const weekends = new Set(input.weekendDays);
  const result: DayCount = { days: 0, countedDates: [], skippedWeekends: [], skippedHolidays: [] };
  for (const day of eachDay(input.startDate, input.endDate)) {
    if (weekends.has(weekday(day)) && !input.countWeekends) {
      result.skippedWeekends.push(day);
    } else if (input.holidays.has(day) && !input.countHolidays) {
      result.skippedHolidays.push(day);
    } else {
      result.countedDates.push(day);
    }
  }
  const half = input.dayPart !== 'full' && input.startDate === input.endDate;
  result.days = result.countedDates.length * (half ? 0.5 : 1);
  return result;
}

// ---------------------------------------------------------------------------
// Policy resolution: type defaults < policy defaults < per-type entitlement.
// ---------------------------------------------------------------------------

export type PolicyWithEntitlements = PolicyRow & { entitlements: EntitlementRow[] };

export type LeaveRule = {
  policyId: string | null;
  annualQuota: number;
  accrualFrequency: Frequency;
  accrualRate: number;
  maxBalance: number | null;
  carryforwardAllowed: boolean;
  carryforwardLimit: number | null;
  encashmentAllowed: boolean;
};

function specificity(policy: PolicyRow): number {
  return [policy.departmentId, policy.appliesToEmploymentType, policy.appliesToLocation].filter(
    (value) => value !== null,
  ).length;
}

function policyMatches(policy: PolicyRow, employee: LeaveEmployee): boolean {
  if (policy.departmentId !== null && policy.departmentId !== employee.departmentId) return false;
  if (policy.appliesToEmploymentType !== null && policy.appliesToEmploymentType !== employee.employmentType) {
    return false;
  }
  if (policy.appliesToLocation !== null) {
    const wanted = policy.appliesToLocation.trim().toLowerCase();
    const places = [employee.city, employee.country].map((place) => place?.trim().toLowerCase());
    if (!places.includes(wanted)) return false;
  }
  return true;
}

/** The most specific active policy that governs `type` for this employee. */
export function resolveRule(
  type: LeaveTypeRow,
  employee: LeaveEmployee,
  policies: readonly PolicyWithEntitlements[],
): LeaveRule {
  const candidates = policies
    .filter((policy) => policy.isActive && policyMatches(policy, employee))
    .map((policy) => ({ policy, entitlement: policy.entitlements.find((e) => e.leaveTypeId === type.id) }))
    .filter((entry): entry is { policy: PolicyWithEntitlements; entitlement: EntitlementRow } => entry.entitlement !== undefined)
    .sort(
      (a, b) =>
        specificity(b.policy) - specificity(a.policy) ||
        b.policy.createdAt.getTime() - a.policy.createdAt.getTime(),
    );
  const best = candidates[0];
  if (best === undefined) {
    return {
      policyId: null,
      annualQuota: type.annualQuota,
      accrualFrequency: type.accrualFrequency,
      accrualRate: type.accrualRate,
      maxBalance: type.maxBalance,
      carryforwardAllowed: type.carryforwardAllowed,
      carryforwardLimit: type.carryforwardLimit,
      encashmentAllowed: type.encashmentAllowed,
    };
  }
  const { policy, entitlement: ent } = best;
  return {
    policyId: policy.id,
    annualQuota: ent.annualQuota ?? type.annualQuota,
    accrualFrequency: ent.accrualFrequency ?? policy.accrualFrequency ?? type.accrualFrequency,
    accrualRate: ent.accrualRate ?? policy.accrualRate ?? type.accrualRate,
    maxBalance: ent.maxBalance ?? policy.maxBalance ?? type.maxBalance,
    carryforwardAllowed: ent.carryforwardAllowed ?? policy.carryforwardAllowed ?? type.carryforwardAllowed,
    carryforwardLimit: ent.carryforwardLimit ?? policy.carryforwardLimit ?? type.carryforwardLimit,
    encashmentAllowed: ent.encashmentAllowed ?? policy.encashmentAllowed ?? type.encashmentAllowed,
  };
}

/** Opening allocation for a year: full quota, pro-rated in the joining year, nothing for accruing types. */
export function openingAllocation(rule: LeaveRule, type: LeaveTypeRow, employee: LeaveEmployee, year: number): number {
  if (!type.isPaid || type.isCompOff || rule.accrualFrequency !== 'none' || rule.annualQuota <= 0) return 0;
  const joinYear = yearOf(employee.joinDate);
  if (joinYear > year) return 0;
  if (joinYear < year) return rule.annualQuota;
  const monthsLeft = 12 - (Number(employee.joinDate.slice(5, 7)) - 1);
  return Math.min(rule.annualQuota, roundHalf((rule.annualQuota * monthsLeft) / 12));
}

export type AccrualPeriod = { key: string; start: string; end: string; perYear: number };

export function accrualPeriod(frequency: Exclude<Frequency, 'none'>, asOf: string): AccrualPeriod {
  const year = yearOf(asOf);
  const month = Number(asOf.slice(5, 7));
  const pad = (value: number) => String(value).padStart(2, '0');
  if (frequency === 'monthly') {
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return { key: `${year}-${pad(month)}`, start: `${year}-${pad(month)}-01`, end: `${year}-${pad(month)}-${pad(last)}`, perYear: 12 };
  }
  if (frequency === 'quarterly') {
    const quarter = Math.floor((month - 1) / 3);
    const startMonth = quarter * 3 + 1;
    const last = new Date(Date.UTC(year, startMonth + 2, 0)).getUTCDate();
    return {
      key: `${year}-Q${quarter + 1}`,
      start: `${year}-${pad(startMonth)}-01`,
      end: `${year}-${pad(startMonth + 2)}-${pad(last)}`,
      perYear: 4,
    };
  }
  return { key: String(year), start: `${year}-01-01`, end: `${year}-12-31`, perYear: 1 };
}

/** Days credited for one period, pro-rated for people who joined part-way through it. */
export function accrualAmount(rule: LeaveRule, employee: LeaveEmployee, period: AccrualPeriod): number {
  const base = rule.accrualRate > 0 ? rule.accrualRate : rule.annualQuota / period.perYear;
  if (base <= 0 || employee.joinDate > period.end) return 0;
  if (employee.joinDate <= period.start) return round2(base);
  const total = diffDays(period.start, period.end) + 1;
  const worked = diffDays(employee.joinDate, period.end) + 1;
  return round2((base * worked) / total);
}

// ---------------------------------------------------------------------------
// Access: manager/HR/self checks shared by every leave service.
// ---------------------------------------------------------------------------

export type LeaveScope = PeopleScope & {
  /** The caller has at least one direct report. */
  isManager: boolean;
};

export class LeaveAccess {
  private readonly config = new LeaveConfigRepository();

  constructor(private readonly access: PeopleAccess) {}

  async scope(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<LeaveScope> {
    const base = await this.access.scope(tx, actor, workspaceId, LEAVE_SLUG);
    const isManager =
      base.selfEmployeeId !== null &&
      (await this.config.directReportCount(tx, workspaceId, base.selfEmployeeId)) > 0;
    return { ...base, isManager };
  }

  requireHr(scope: PeopleScope, message?: string): void {
    this.access.requireHr(scope, message);
  }

  requireSelf(scope: PeopleScope): string {
    return this.access.requireSelf(scope);
  }

  /** HR, the person themselves, or their direct manager may read the records. */
  canView(scope: PeopleScope, employee: Pick<LeaveEmployee, 'id' | 'managerId'>): boolean {
    return (
      scope.isHr ||
      scope.selfEmployeeId === employee.id ||
      (scope.selfEmployeeId !== null && employee.managerId === scope.selfEmployeeId)
    );
  }

  requireView(scope: PeopleScope, employee: Pick<LeaveEmployee, 'id' | 'managerId'>): void {
    if (!this.canView(scope, employee)) {
      throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only view your own or your team\'s leave');
    }
  }

  /** Approve/reject: HR or the direct manager. Nobody approves their own, except an admin. */
  requireDecider(scope: PeopleScope, employee: Pick<LeaveEmployee, 'id' | 'managerId'>): void {
    const own = scope.selfEmployeeId !== null && scope.selfEmployeeId === employee.id;
    if (own && !scope.privileged) {
      throw new AuthorizationError('LEAVE_SELF_APPROVAL', 'You cannot approve or reject your own request');
    }
    const manages = scope.selfEmployeeId !== null && employee.managerId === scope.selfEmployeeId;
    if (!scope.isHr && !manages) {
      throw new AuthorizationError('LEAVE_NOT_APPROVER', 'Only the manager or HR can decide this request');
    }
  }

  /** Who a "team" view covers for this caller: null = everyone (HR), else their own id. */
  teamFilter(scope: PeopleScope): string | null {
    return scope.isHr ? null : scope.selfEmployeeId;
  }
}

export function leaveUrl(scope: Pick<PeopleScope, 'organizationId' | 'workspaceId'>): string {
  return `/org/${scope.organizationId}/w/${scope.workspaceId}/people/leave`;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  // Neutralise spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(text) && Number.isNaN(Number(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return [headers.map(csvCell).join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\r\n');
}
