import { orm } from '../../database/orm.js';
import { PeoLeaveRequestRecord } from '../../persistence/peo-leave-request.record.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

/** Leave types, policies (+ per-type entitlements), settings and read-only helpers. */

export type Frequency = 'none' | 'monthly' | 'quarterly' | 'yearly';

export type LeaveTypeRow = {
  id: string;
  workspaceId: string;
  code: string;
  name: string;
  description: string | null;
  color: string;
  isPaid: boolean;
  isActive: boolean;
  isCompOff: boolean;
  annualQuota: number;
  accrualFrequency: Frequency;
  accrualRate: number;
  maxBalance: number | null;
  carryforwardAllowed: boolean;
  carryforwardLimit: number | null;
  encashmentAllowed: boolean;
  lopOverflow: boolean;
  allowHalfDay: boolean;
  minNoticeDays: number;
  maxConsecutiveDays: number | null;
  requiresReason: boolean;
  requiresAttachment: boolean;
  countWeekends: boolean;
  countHolidays: boolean;
  compOffExpiryDays: number;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
};

export type LeaveTypeWrite = Partial<
  Omit<LeaveTypeRow, 'id' | 'workspaceId' | 'createdAt' | 'updatedAt'>
>;

export type EntitlementRow = {
  policyId: string;
  leaveTypeId: string;
  leaveTypeName: string;
  annualQuota: number | null;
  accrualFrequency: Frequency | null;
  accrualRate: number | null;
  maxBalance: number | null;
  carryforwardAllowed: boolean | null;
  carryforwardLimit: number | null;
  encashmentAllowed: boolean | null;
};

export type PolicyRow = {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  departmentId: string | null;
  departmentName: string | null;
  appliesToEmploymentType: string | null;
  appliesToLocation: string | null;
  accrualFrequency: Frequency | null;
  accrualRate: number | null;
  maxBalance: number | null;
  carryforwardAllowed: boolean | null;
  carryforwardLimit: number | null;
  encashmentAllowed: boolean | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type PolicyWrite = Partial<
  Omit<PolicyRow, 'id' | 'workspaceId' | 'departmentName' | 'createdAt' | 'updatedAt'>
>;

export type LeaveSettingsRow = {
  weekendDays: number[];
  backdateLimitDays: number;
};

export type LeaveEmployee = {
  id: string;
  userId: string | null;
  organizationId: string;
  workspaceId: string;
  name: string;
  email: string;
  status: string;
  joinDate: string;
  employmentType: string;
  departmentId: string | null;
  departmentName: string | null;
  city: string | null;
  country: string | null;
  managerId: string | null;
  managerUserId: string | null;
  salary: number | null;
  currency: string;
  avatarUrl: string | null;
};

const TYPE_COLUMN: Record<keyof LeaveTypeWrite, string> = {
  code: 'code',
  name: 'name',
  description: 'description',
  color: 'color',
  isPaid: 'is_paid',
  isActive: 'is_active',
  isCompOff: 'is_comp_off',
  annualQuota: 'annual_quota',
  accrualFrequency: 'accrual_frequency',
  accrualRate: 'accrual_rate',
  maxBalance: 'max_balance',
  carryforwardAllowed: 'carryforward_allowed',
  carryforwardLimit: 'carryforward_limit',
  encashmentAllowed: 'encashment_allowed',
  lopOverflow: 'lop_overflow',
  allowHalfDay: 'allow_half_day',
  minNoticeDays: 'min_notice_days',
  maxConsecutiveDays: 'max_consecutive_days',
  requiresReason: 'requires_reason',
  requiresAttachment: 'requires_attachment',
  countWeekends: 'count_weekends',
  countHolidays: 'count_holidays',
  compOffExpiryDays: 'comp_off_expiry_days',
  sortOrder: 'sort_order',
};

const POLICY_COLUMN: Record<keyof PolicyWrite, string> = {
  name: 'name',
  description: 'description',
  departmentId: 'department_id',
  appliesToEmploymentType: 'applies_to_employment_type',
  appliesToLocation: 'applies_to_location',
  accrualFrequency: 'accrual_frequency',
  accrualRate: 'accrual_rate',
  maxBalance: 'max_balance',
  carryforwardAllowed: 'carryforward_allowed',
  carryforwardLimit: 'carryforward_limit',
  encashmentAllowed: 'encashment_allowed',
  isActive: 'is_active',
};

const TYPE_SELECT = `
  SELECT t.id, t.workspace_id AS "workspaceId", t.code, t.name, t.description, t.color,
         t.is_paid AS "isPaid", t.is_active AS "isActive", t.is_comp_off AS "isCompOff",
         t.annual_quota::float8 AS "annualQuota",
         t.accrual_frequency AS "accrualFrequency",
         t.accrual_rate::float8 AS "accrualRate",
         t.max_balance::float8 AS "maxBalance",
         t.carryforward_allowed AS "carryforwardAllowed",
         t.carryforward_limit::float8 AS "carryforwardLimit",
         t.encashment_allowed AS "encashmentAllowed",
         t.lop_overflow AS "lopOverflow",
         t.allow_half_day AS "allowHalfDay",
         t.min_notice_days AS "minNoticeDays",
         t.max_consecutive_days AS "maxConsecutiveDays",
         t.requires_reason AS "requiresReason",
         t.requires_attachment AS "requiresAttachment",
         t.count_weekends AS "countWeekends",
         t.count_holidays AS "countHolidays",
         t.comp_off_expiry_days AS "compOffExpiryDays",
         t.sort_order AS "sortOrder",
         t.created_at AS "createdAt", t.updated_at AS "updatedAt"
    FROM peo_leave_types t`;

const POLICY_SELECT = `
  SELECT p.id, p.workspace_id AS "workspaceId", p.name, p.description,
         p.department_id AS "departmentId", d.name AS "departmentName",
         p.applies_to_employment_type AS "appliesToEmploymentType",
         p.applies_to_location AS "appliesToLocation",
         p.accrual_frequency AS "accrualFrequency",
         p.accrual_rate::float8 AS "accrualRate",
         p.max_balance::float8 AS "maxBalance",
         p.carryforward_allowed AS "carryforwardAllowed",
         p.carryforward_limit::float8 AS "carryforwardLimit",
         p.encashment_allowed AS "encashmentAllowed",
         p.is_active AS "isActive",
         p.created_at AS "createdAt", p.updated_at AS "updatedAt"
    FROM peo_leave_policies p
    LEFT JOIN cfg_options d ON d.id = p.department_id`;

const EMPLOYEE_SELECT = `
  SELECT e.id, e.user_id AS "userId", e.organization_id AS "organizationId",
         e.workspace_id AS "workspaceId",
         trim(e.first_name || ' ' || e.last_name) AS name, e.email, e.status,
         to_char(e.join_date, 'YYYY-MM-DD') AS "joinDate",
         e.employment_type AS "employmentType",
         e.department_id AS "departmentId", d.name AS "departmentName",
         e.city, e.country, e.manager_id AS "managerId", m.user_id AS "managerUserId",
         e.salary::float8 AS salary, e.currency, e.avatar_url AS "avatarUrl"
    FROM peo_employees e
    LEFT JOIN cfg_options d ON d.id = e.department_id
    LEFT JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL`;

export class LeaveConfigRepository {
  // -- types ---------------------------------------------------------------

  async listTypes(sql: SqlExecutor, workspaceId: string, includeInactive: boolean): Promise<LeaveTypeRow[]> {
    return sql.query<LeaveTypeRow>(
      `${TYPE_SELECT}
        WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND ($2::boolean OR t.is_active)
        ORDER BY t.sort_order, lower(t.name)`,
      [workspaceId, includeInactive],
    );
  }

  async findType(sql: SqlExecutor, workspaceId: string, id: string): Promise<LeaveTypeRow | null> {
    const rows = await sql.query<LeaveTypeRow>(
      `${TYPE_SELECT} WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async typeCodeTaken(sql: SqlExecutor, workspaceId: string, code: string, exceptId?: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_leave_types
        WHERE workspace_id = $1 AND lower(code) = lower($2) AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, code, exceptId ?? null],
    );
    return rows.length > 0;
  }

  async typeNameTaken(sql: SqlExecutor, workspaceId: string, name: string, exceptId?: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_leave_types
        WHERE workspace_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, name, exceptId ?? null],
    );
    return rows.length > 0;
  }

  async compOffType(sql: SqlExecutor, workspaceId: string): Promise<LeaveTypeRow | null> {
    const rows = await sql.query<LeaveTypeRow>(
      `${TYPE_SELECT}
        WHERE t.workspace_id = $1 AND t.is_comp_off AND t.is_active AND t.deleted_at IS NULL
        ORDER BY t.sort_order, t.created_at LIMIT 1`,
      [workspaceId],
    );
    return rows[0] ?? null;
  }

  async typeCount(sql: SqlExecutor, workspaceId: string): Promise<number> {
    const rows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_leave_types WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    return rows[0]?.total ?? 0;
  }

  async insertType(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; createdBy: string; values: LeaveTypeWrite },
  ): Promise<void> {
    const entries = Object.entries(input.values).filter(([, v]) => v !== undefined) as [keyof LeaveTypeWrite, unknown][];
    const columns = ['id', 'workspace_id', 'created_by', ...entries.map(([k]) => TYPE_COLUMN[k])];
    const params = [input.id, input.workspaceId, input.createdBy, ...entries.map(([, v]) => v)];
    await sql.query(
      `INSERT INTO peo_leave_types (${columns.join(', ')})
       VALUES (${params.map((_, i) => `$${i + 1}`).join(', ')})`,
      params,
    );
  }

  async updateType(sql: SqlExecutor, workspaceId: string, id: string, values: LeaveTypeWrite): Promise<void> {
    const entries = Object.entries(values).filter(([, v]) => v !== undefined) as [keyof LeaveTypeWrite, unknown][];
    if (entries.length === 0) return;
    const sets = entries.map(([k], i) => `${TYPE_COLUMN[k]} = $${i + 3}`);
    await sql.query(
      `UPDATE peo_leave_types SET ${sets.join(', ')}, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, ...entries.map(([, v]) => v)],
    );
  }

  async softDeleteType(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_types SET deleted_at = now(), is_active = false, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }

  /** Open work (pending requests) that would be orphaned by retiring the type. */
  async typeHasPending(sql: SqlExecutor, id: string): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok FROM peo_leave_requests WHERE leave_type_id = $1 AND status = 'pending' LIMIT 1`,
    //   [id],
    // );
    return orm().exists(PeoLeaveRequestRecord, {
      where: { leaveTypeId: id, status: 'pending' },
    });
  }

  // -- policies ------------------------------------------------------------

  async listPolicies(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { departmentId?: string; includeInactive: boolean },
  ): Promise<PolicyRow[]> {
    return sql.query<PolicyRow>(
      `${POLICY_SELECT}
        WHERE p.workspace_id = $1 AND p.deleted_at IS NULL
          AND ($2::boolean OR p.is_active)
          AND ($3::uuid IS NULL OR p.department_id = $3)
        ORDER BY p.created_at DESC`,
      [workspaceId, filter.includeInactive, filter.departmentId ?? null],
    );
  }

  async findPolicy(sql: SqlExecutor, workspaceId: string, id: string): Promise<PolicyRow | null> {
    const rows = await sql.query<PolicyRow>(
      `${POLICY_SELECT} WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async entitlements(sql: SqlExecutor, policyIds: readonly string[]): Promise<EntitlementRow[]> {
    if (policyIds.length === 0) return [];
    return sql.query<EntitlementRow>(
      `SELECT x.policy_id AS "policyId", x.leave_type_id AS "leaveTypeId", t.name AS "leaveTypeName",
              x.annual_quota::float8 AS "annualQuota", x.accrual_frequency AS "accrualFrequency",
              x.accrual_rate::float8 AS "accrualRate", x.max_balance::float8 AS "maxBalance",
              x.carryforward_allowed AS "carryforwardAllowed",
              x.carryforward_limit::float8 AS "carryforwardLimit",
              x.encashment_allowed AS "encashmentAllowed"
         FROM peo_leave_policy_entitlements x
         JOIN peo_leave_types t ON t.id = x.leave_type_id
        WHERE x.policy_id = ANY($1::uuid[])
        ORDER BY t.sort_order, lower(t.name)`,
      [policyIds],
    );
  }

  async insertPolicy(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; createdBy: string; values: PolicyWrite & { name: string } },
  ): Promise<void> {
    const entries = Object.entries(input.values).filter(([, v]) => v !== undefined) as [keyof PolicyWrite, unknown][];
    const columns = ['id', 'workspace_id', 'created_by', ...entries.map(([k]) => POLICY_COLUMN[k])];
    const params = [input.id, input.workspaceId, input.createdBy, ...entries.map(([, v]) => v)];
    await sql.query(
      `INSERT INTO peo_leave_policies (${columns.join(', ')})
       VALUES (${params.map((_, i) => `$${i + 1}`).join(', ')})`,
      params,
    );
  }

  async updatePolicy(sql: SqlExecutor, workspaceId: string, id: string, values: PolicyWrite): Promise<void> {
    const entries = Object.entries(values).filter(([, v]) => v !== undefined) as [keyof PolicyWrite, unknown][];
    if (entries.length === 0) {
      await sql.query(`UPDATE peo_leave_policies SET updated_at = now() WHERE workspace_id = $1 AND id = $2`, [workspaceId, id]);
      return;
    }
    const sets = entries.map(([k], i) => `${POLICY_COLUMN[k]} = $${i + 3}`);
    await sql.query(
      `UPDATE peo_leave_policies SET ${sets.join(', ')}, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, ...entries.map(([, v]) => v)],
    );
  }

  async replaceEntitlements(
    sql: SqlExecutor,
    policyId: string,
    items: readonly {
      leaveTypeId: string;
      annualQuota?: number | null;
      accrualFrequency?: Frequency | null;
      accrualRate?: number | null;
      maxBalance?: number | null;
      carryforwardAllowed?: boolean | null;
      carryforwardLimit?: number | null;
      encashmentAllowed?: boolean | null;
    }[],
  ): Promise<void> {
    await sql.query(`DELETE FROM peo_leave_policy_entitlements WHERE policy_id = $1`, [policyId]);
    for (const item of items) {
      await sql.query(
        `INSERT INTO peo_leave_policy_entitlements
           (policy_id, leave_type_id, annual_quota, accrual_frequency, accrual_rate, max_balance,
            carryforward_allowed, carryforward_limit, encashment_allowed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          policyId,
          item.leaveTypeId,
          item.annualQuota ?? null,
          item.accrualFrequency ?? null,
          item.accrualRate ?? null,
          item.maxBalance ?? null,
          item.carryforwardAllowed ?? null,
          item.carryforwardLimit ?? null,
          item.encashmentAllowed ?? null,
        ],
      );
    }
  }

  async softDeletePolicy(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_policies SET deleted_at = now(), is_active = false, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }

  // -- settings ------------------------------------------------------------

  async settings(sql: SqlExecutor, workspaceId: string): Promise<LeaveSettingsRow> {
    const rows = await sql.query<LeaveSettingsRow>(
      `SELECT weekend_days::int[] AS "weekendDays", backdate_limit_days AS "backdateLimitDays"
         FROM peo_leave_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    return rows[0] ?? { weekendDays: [0, 6], backdateLimitDays: 30 };
  }

  async saveSettings(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    values: { weekendDays?: number[]; backdateLimitDays?: number },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_leave_settings (workspace_id, weekend_days, backdate_limit_days, updated_by)
       VALUES ($1, COALESCE($2::smallint[], '{0,6}'), COALESCE($3::int, 30), $4)
       ON CONFLICT (workspace_id) DO UPDATE SET
         weekend_days = COALESCE($2::smallint[], peo_leave_settings.weekend_days),
         backdate_limit_days = COALESCE($3::int, peo_leave_settings.backdate_limit_days),
         updated_by = $4, updated_at = now()`,
      [workspaceId, values.weekendDays ?? null, values.backdateLimitDays ?? null, userId],
    );
  }

  // -- read-only helpers over other domains --------------------------------

  /** Company/public holidays inside a range (optional holidays never block leave). */
  async holidayDates(sql: SqlExecutor, workspaceId: string, from: string, to: string): Promise<string[]> {
    const rows = await sql.query<{ day: string }>(
      `SELECT DISTINCT to_char(holiday_date, 'YYYY-MM-DD') AS day
         FROM peo_holidays
        WHERE workspace_id = $1 AND deleted_at IS NULL AND kind IN ('public', 'company')
          AND holiday_date BETWEEN $2::date AND $3::date`,
      [workspaceId, from, to],
    );
    return rows.map((row) => row.day);
  }

  async holidaysBetween(
    sql: SqlExecutor,
    workspaceId: string,
    from: string,
    to: string,
  ): Promise<{ id: string; name: string; date: string; kind: string }[]> {
    return sql.query(
      `SELECT id, name, to_char(holiday_date, 'YYYY-MM-DD') AS date, kind
         FROM peo_holidays
        WHERE workspace_id = $1 AND deleted_at IS NULL AND holiday_date BETWEEN $2::date AND $3::date
        ORDER BY holiday_date`,
      [workspaceId, from, to],
    );
  }

  async employee(sql: SqlExecutor, workspaceId: string, id: string): Promise<LeaveEmployee | null> {
    const rows = await sql.query<LeaveEmployee>(
      `${EMPLOYEE_SELECT} WHERE e.workspace_id = $1 AND e.id = $2 AND e.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  /** Active (or on-leave) employees that take part in accruals. */
  async accruableEmployees(sql: SqlExecutor, workspaceId: string): Promise<LeaveEmployee[]> {
    return sql.query<LeaveEmployee>(
      `${EMPLOYEE_SELECT}
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active', 'on_leave')
        ORDER BY lower(e.first_name), lower(e.last_name)`,
      [workspaceId],
    );
  }

  async directReportCount(sql: SqlExecutor, workspaceId: string, managerId: string): Promise<number> {
    const rows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_employees
        WHERE workspace_id = $1 AND manager_id = $2 AND deleted_at IS NULL AND status <> 'terminated'`,
      [workspaceId, managerId],
    );
    return rows[0]?.total ?? 0;
  }

  /** Every workspace that has at least one employee (scheduler entry point). */
  async workspaceIds(sql: SqlExecutor): Promise<string[]> {
    const rows = await sql.query<{ id: string }>(
      `SELECT DISTINCT workspace_id AS id FROM peo_employees WHERE deleted_at IS NULL`,
    );
    return rows.map((row) => row.id);
  }

  async syncEmployeeBalance(sql: SqlExecutor, employeeId: string, year: number): Promise<void> {
    await sql.query(
      `UPDATE peo_employees e SET leave_balance = COALESCE((
         SELECT GREATEST(sum(b.allocated - b.used - b.pending - b.encashed - b.expired - b.carried_out), 0)
           FROM peo_leave_balances b
           JOIN peo_leave_types t ON t.id = b.leave_type_id
          WHERE b.employee_id = e.id AND b.year = $2 AND t.is_paid AND NOT t.is_comp_off), 0)
       WHERE e.id = $1`,
      [employeeId, year],
    );
  }
}
