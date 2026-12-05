import { IsNull } from 'typeorm';

import { orm } from '../../database/orm.js';
import type { PageQuery } from '../../http/page.js';
import { RoleRecord } from '../../persistence/role.record.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

/**
 * Conventions used by every People repository:
 *  - `date` columns are returned as `YYYY-MM-DD` text (never JS Date) so there is
 *    no timezone drift; `timestamptz` columns come back as Date and serialize to ISO.
 *  - numeric columns are cast to float8 in SQL so they arrive as numbers.
 */
export type EmployeeRow = {
  id: string;
  organizationId: string;
  workspaceId: string;
  userId: string | null;
  employeeCode: string | null;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  jobTitle: string;
  departmentId: string | null;
  departmentName: string | null;
  designationId: string | null;
  designationName: string | null;
  managerId: string | null;
  managerName: string | null;
  employmentType: string;
  status: string;
  joinDate: string;
  leaveDate: string | null;
  salary: number | null;
  currency: string;
  address: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  avatarUrl: string | null;
  bio: string | null;
  skills: string[];
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  leaveBalance: number;
  overtimeThresholdMinutes: number;
  shiftId: string | null;
  directReportCount: number;
  createdAt: Date;
  updatedAt: Date;
};

export type EmployeeFilter = {
  search?: string;
  status?: string;
  departmentId?: string;
  managerId?: string;
};

export type EmployeeWrite = {
  userId?: string | null;
  employeeCode?: string | null;
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string | null;
  jobTitle?: string;
  departmentId?: string | null;
  designationId?: string | null;
  managerId?: string | null;
  employmentType?: string;
  status?: string;
  joinDate?: string;
  leaveDate?: string | null;
  salary?: number | null;
  currency?: string;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  avatarUrl?: string | null;
  bio?: string | null;
  skills?: string[];
  emergencyContactName?: string | null;
  emergencyContactPhone?: string | null;
  leaveBalance?: number;
  overtimeThresholdMinutes?: number;
  shiftId?: string | null;
};

export type OrgChartRow = {
  id: string;
  name: string;
  jobTitle: string;
  departmentName: string | null;
  managerId: string | null;
  status: string;
  avatarUrl: string | null;
};

export type EmployeeOption = {
  id: string;
  name: string;
  email: string;
  jobTitle: string;
  userId: string | null;
};

export type ImportableMember = {
  userId: string;
  firstName: string;
  lastName: string;
  email: string;
};

const COLUMN_BY_FIELD: Record<keyof EmployeeWrite, string> = {
  userId: 'user_id',
  employeeCode: 'employee_code',
  firstName: 'first_name',
  lastName: 'last_name',
  email: 'email',
  phone: 'phone',
  jobTitle: 'job_title',
  departmentId: 'department_id',
  designationId: 'designation_id',
  managerId: 'manager_id',
  employmentType: 'employment_type',
  status: 'status',
  joinDate: 'join_date',
  leaveDate: 'leave_date',
  salary: 'salary',
  currency: 'currency',
  address: 'address',
  city: 'city',
  state: 'state',
  country: 'country',
  avatarUrl: 'avatar_url',
  bio: 'bio',
  skills: 'skills',
  emergencyContactName: 'emergency_contact_name',
  emergencyContactPhone: 'emergency_contact_phone',
  leaveBalance: 'leave_balance',
  overtimeThresholdMinutes: 'overtime_threshold_minutes',
  shiftId: 'shift_id',
};

/** `$1` is always the "include salary" flag. */
const SELECT = `
  SELECT e.id,
         e.organization_id AS "organizationId",
         e.workspace_id AS "workspaceId",
         e.user_id AS "userId",
         e.employee_code AS "employeeCode",
         e.first_name AS "firstName",
         e.last_name AS "lastName",
         e.email,
         e.phone,
         e.job_title AS "jobTitle",
         e.department_id AS "departmentId",
         dept.name AS "departmentName",
         e.designation_id AS "designationId",
         des.name AS "designationName",
         e.manager_id AS "managerId",
         NULLIF(trim(coalesce(mgr.first_name, '') || ' ' || coalesce(mgr.last_name, '')), '') AS "managerName",
         e.employment_type AS "employmentType",
         e.status,
         to_char(e.join_date, 'YYYY-MM-DD') AS "joinDate",
         to_char(e.leave_date, 'YYYY-MM-DD') AS "leaveDate",
         CASE WHEN $1::boolean THEN e.salary::float8 END AS salary,
         e.currency,
         e.address,
         e.city,
         e.state,
         e.country,
         e.avatar_url AS "avatarUrl",
         e.bio,
         e.skills,
         e.emergency_contact_name AS "emergencyContactName",
         e.emergency_contact_phone AS "emergencyContactPhone",
         e.leave_balance::float8 AS "leaveBalance",
         e.overtime_threshold_minutes AS "overtimeThresholdMinutes",
         e.shift_id AS "shiftId",
         (SELECT count(*)::int FROM peo_employees r
           WHERE r.manager_id = e.id AND r.deleted_at IS NULL) AS "directReportCount",
         e.created_at AS "createdAt",
         e.updated_at AS "updatedAt"
    FROM peo_employees e
    LEFT JOIN cfg_options dept ON dept.id = e.department_id
    LEFT JOIN cfg_options des ON des.id = e.designation_id
    LEFT JOIN peo_employees mgr ON mgr.id = e.manager_id`;

export class EmployeeRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: EmployeeFilter,
    page: PageQuery,
    includeSalary: boolean,
  ): Promise<{ items: EmployeeRow[]; total: number }> {
    const where = `
      WHERE e.workspace_id = $2
        AND e.deleted_at IS NULL
        AND ($3::text IS NULL OR e.status = $3)
        AND ($4::uuid IS NULL OR e.department_id = $4)
        AND ($5::uuid IS NULL OR e.manager_id = $5)
        AND ($6::text IS NULL OR (
              e.first_name ILIKE $6 OR e.last_name ILIKE $6 OR e.email ILIKE $6
              OR e.job_title ILIKE $6 OR e.employee_code ILIKE $6
              OR (e.first_name || ' ' || e.last_name) ILIKE $6))`;
    const search = filter.search ? `%${escapeLike(filter.search)}%` : null;
    const params = [
      includeSalary,
      workspaceId,
      filter.status ?? null,
      filter.departmentId ?? null,
      filter.managerId ?? null,
      search,
    ];
    const items = await sql.query<EmployeeRow>(
      `${SELECT} ${where}
       ORDER BY lower(e.first_name), lower(e.last_name)
       LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    // The count has no salary column, so Postgres can't infer `$1`'s type — pin it
    // with a harmless cast so we can reuse the exact same WHERE and params.
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_employees e ${where} AND $1::boolean IS NOT NULL`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async find(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    includeSalary: boolean,
  ): Promise<EmployeeRow | null> {
    const rows = await sql.query<EmployeeRow>(
      `${SELECT} WHERE e.workspace_id = $2 AND e.id = $3 AND e.deleted_at IS NULL`,
      [includeSalary, workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async findByUser(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    includeSalary: boolean,
  ): Promise<EmployeeRow | null> {
    const rows = await sql.query<EmployeeRow>(
      `${SELECT} WHERE e.workspace_id = $2 AND e.user_id = $3 AND e.deleted_at IS NULL`,
      [includeSalary, workspaceId, userId],
    );
    return rows[0] ?? null;
  }

  async emailTaken(
    sql: SqlExecutor,
    workspaceId: string,
    email: string,
    exceptId?: string,
  ): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_employees
        WHERE workspace_id = $1 AND lower(email) = lower($2) AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, email, exceptId ?? null],
    );
    return rows.length > 0;
  }

  async codeTaken(
    sql: SqlExecutor,
    workspaceId: string,
    code: string,
    exceptId?: string,
  ): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_employees
        WHERE workspace_id = $1 AND lower(employee_code) = lower($2) AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, code, exceptId ?? null],
    );
    return rows.length > 0;
  }

  /** True when `option` is a live option of `kind` visible to this organization. */
  async optionValid(
    sql: SqlExecutor,
    organizationId: string,
    kind: 'department' | 'designation',
    optionId: string,
  ): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM cfg_options
        WHERE id = $1 AND kind = $2 AND deleted_at IS NULL
          AND lifecycle_status = 'active'
          AND (organization_id IS NULL OR organization_id = $3)`,
      [optionId, kind, organizationId],
    );
    return rows.length > 0;
  }

  async insert(
    sql: SqlExecutor,
    input: {
      id: string;
      organizationId: string;
      workspaceId: string;
      createdBy: string;
      values: EmployeeWrite & {
        firstName: string;
        lastName: string;
        email: string;
        jobTitle: string;
        joinDate: string;
      };
    },
  ): Promise<void> {
    const entries = Object.entries(input.values).filter(([, value]) => value !== undefined) as [
      keyof EmployeeWrite,
      unknown,
    ][];
    const columns = ['id', 'organization_id', 'workspace_id', 'created_by'];
    const params: unknown[] = [input.id, input.organizationId, input.workspaceId, input.createdBy];
    for (const [field, value] of entries) {
      columns.push(COLUMN_BY_FIELD[field]);
      params.push(value);
    }
    const placeholders = params.map((_, index) => `$${index + 1}`).join(', ');
    await sql.query(
      `INSERT INTO peo_employees (${columns.join(', ')}) VALUES (${placeholders})`,
      params,
    );
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    values: EmployeeWrite,
  ): Promise<void> {
    const entries = Object.entries(values).filter(([, value]) => value !== undefined) as [
      keyof EmployeeWrite,
      unknown,
    ][];
    if (entries.length === 0) return;
    const sets = entries.map(([field], index) => `${COLUMN_BY_FIELD[field]} = $${index + 3}`);
    await sql.query(
      `UPDATE peo_employees SET ${sets.join(', ')}, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, ...entries.map(([, value]) => value)],
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE peo_employees SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }

  /** Would pointing `employeeId` at `managerId` create a reporting loop? */
  async createsLoop(
    sql: SqlExecutor,
    workspaceId: string,
    employeeId: string,
    managerId: string,
  ): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `WITH RECURSIVE chain AS (
         SELECT id, manager_id FROM peo_employees
          WHERE id = $3 AND workspace_id = $1 AND deleted_at IS NULL
         UNION
         SELECT p.id, p.manager_id FROM peo_employees p
           JOIN chain c ON p.id = c.manager_id
          WHERE p.deleted_at IS NULL
       )
       SELECT true AS ok FROM chain WHERE id = $2 LIMIT 1`,
      [workspaceId, employeeId, managerId],
    );
    return rows.length > 0;
  }

  async options(sql: SqlExecutor, workspaceId: string): Promise<EmployeeOption[]> {
    return sql.query<EmployeeOption>(
      `SELECT id,
              trim(first_name || ' ' || last_name) AS name,
              email,
              job_title AS "jobTitle",
              user_id AS "userId"
         FROM peo_employees
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status <> 'terminated'
        ORDER BY lower(first_name), lower(last_name)`,
      [workspaceId],
    );
  }

  async orgChart(sql: SqlExecutor, workspaceId: string): Promise<OrgChartRow[]> {
    return sql.query<OrgChartRow>(
      `SELECT e.id,
              trim(e.first_name || ' ' || e.last_name) AS name,
              e.job_title AS "jobTitle",
              d.name AS "departmentName",
              e.manager_id AS "managerId",
              e.status,
              e.avatar_url AS "avatarUrl"
         FROM peo_employees e
         LEFT JOIN cfg_options d ON d.id = e.department_id
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status <> 'terminated'
        ORDER BY lower(e.first_name), lower(e.last_name)`,
      [workspaceId],
    );
  }

  /** Workspace members that do not have an employee profile yet. */
  async importableMembers(sql: SqlExecutor, workspaceId: string): Promise<ImportableMember[]> {
    return sql.query<ImportableMember>(
      `SELECT u.id AS "userId", u.first_name AS "firstName", u.last_name AS "lastName", u.email
         FROM core_members m
         JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
        WHERE m.workspace_id = $1 AND m.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM peo_employees e
             WHERE e.workspace_id = m.workspace_id AND e.user_id = u.id AND e.deleted_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM peo_employees e
             WHERE e.workspace_id = m.workspace_id AND lower(e.email) = lower(u.email) AND e.deleted_at IS NULL)
        ORDER BY lower(u.first_name), lower(u.last_name)`,
      [workspaceId],
    );
  }

  /** Workspace member without a linked employee row (same rules as importableMembers). */
  async memberWithoutEmployeeProfile(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
  ): Promise<ImportableMember | null> {
    const rows = await sql.query<ImportableMember>(
      `SELECT u.id AS "userId", u.first_name AS "firstName", u.last_name AS "lastName", u.email
         FROM core_members m
         JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
        WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM peo_employees e
             WHERE e.workspace_id = m.workspace_id AND e.user_id = u.id AND e.deleted_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM peo_employees e
             WHERE e.workspace_id = m.workspace_id AND lower(e.email) = lower(u.email) AND e.deleted_at IS NULL)
        LIMIT 1`,
      [workspaceId, userId],
    );
    return rows[0] ?? null;
  }

  /** User account that may clock in without a core_members row (e.g. platform admin visiting a workspace). */
  async userWithoutEmployeeProfile(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
  ): Promise<ImportableMember | null> {
    const rows = await sql.query<ImportableMember>(
      `SELECT u.id AS "userId", u.first_name AS "firstName", u.last_name AS "lastName", u.email
         FROM core_users u
        WHERE u.id = $2 AND u.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM peo_employees e
             WHERE e.workspace_id = $1 AND e.user_id = u.id AND e.deleted_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM peo_employees e
             WHERE e.workspace_id = $1 AND lower(e.email) = lower(u.email) AND e.deleted_at IS NULL)
        LIMIT 1`,
      [workspaceId, userId],
    );
    return rows[0] ?? null;
  }

  async memberRoleId(sql: SqlExecutor): Promise<string | null> {
    // const rows = await sql.query<{ id: string }>(
    //   `SELECT id FROM core_roles WHERE slug = 'member' AND deleted_at IS NULL LIMIT 1`,
    // );
    const row = await orm().findOne(RoleRecord, {
      where: { slug: 'member', deletedAt: IsNull() },
    });
    return row?.id ?? null;
  }

  /** Employee count per department / designation (active + on leave only). */
  async headcount(
    sql: SqlExecutor,
    workspaceId: string,
    kind: 'department' | 'designation',
  ): Promise<{ optionId: string; count: number }[]> {
    const column = kind === 'department' ? 'department_id' : 'designation_id';
    return sql.query<{ optionId: string; count: number }>(
      `SELECT ${column} AS "optionId", count(*)::int AS count
         FROM peo_employees
        WHERE workspace_id = $1 AND deleted_at IS NULL
          AND status IN ('active', 'on_leave') AND ${column} IS NOT NULL
        GROUP BY ${column}`,
      [workspaceId],
    );
  }

  async stats(
    sql: SqlExecutor,
    workspaceId: string,
  ): Promise<{ total: number; active: number; onLeave: number; inactive: number; terminated: number }> {
    const rows = await sql.query<{
      total: number;
      active: number;
      onLeave: number;
      inactive: number;
      terminated: number;
    }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'active')::int AS active,
              count(*) FILTER (WHERE status = 'on_leave')::int AS "onLeave",
              count(*) FILTER (WHERE status = 'inactive')::int AS inactive,
              count(*) FILTER (WHERE status = 'terminated')::int AS terminated
         FROM peo_employees
        WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    return rows[0] ?? { total: 0, active: 0, onLeave: 0, inactive: 0, terminated: 0 };
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}
