import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import express, { type NextFunction, type Request, type Response } from 'express';
import pg from 'pg';

import type { Logger } from '../../src/common/logger.js';
import { createManufacturingModule } from '../../src/composition/manufacturing.js';
import { createSupplyModule } from '../../src/composition/supply.js';
import { createDataSource } from '../../src/database/data-source.js';
import { AppError } from '../../src/errors/app-error.js';
import { RequireAuthMiddleware } from '../../src/middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../../src/middleware/require-permission.middleware.js';
import type { OutboxRelay } from '../../src/platform/messaging/outbox.js';
import { PgPoolSingleton } from '../../src/platform/sql/pg-pool.js';
import { PgUnitOfWork } from '../../src/platform/sql/unit-of-work.js';
import type { MailMessage } from '../../src/ports/mailer.port.js';
import type { PermissionService } from '../../src/rbac/permission-service.js';
import { PeopleFileStore } from '../../src/services/people/file-store.js';
import { createObjectStore } from '../../src/storage/object-store.js';
import type { Actor } from '../../src/types/actor.js';
import { useTestDatabase } from '../test-database.js';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
useTestDatabase();

const appUrl = process.env.DATABASE_URL ?? '';
const adminUrl = process.env.MIGRATE_DATABASE_URL ?? appUrl;

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export type TestUser = { userId: string; employeeId: string | null; actor: Actor };
export type Tenant = {
  organizationId: string;
  workspaceId: string;
  admin: TestUser;
  approver: TestUser;
  employee: TestUser;
};

export type Harness = {
  baseUrl: string;
  sql: PgUnitOfWork;
  admin: pg.Pool;
  tenant: Tenant;
  other: Tenant;
  mails: MailMessage[];
  api: <T = any>(user: TestUser, method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: T; headers: Headers }>;
  ws: (tenant: Tenant, rest: string) => string;
  /** Manufacturing API path for a tenant. */
  mfg: (tenant: Tenant, rest: string) => string;
  approveAll: (tenant: Tenant, entityId: string) => Promise<number>;
  tick: (workspaceIds: readonly string[]) => Promise<void>;
  /** Replaces a user's permission levels; returns a function that restores the previous ones. */
  grant: (user: TestUser, levels: Record<string, number>) => () => void;
  close: () => Promise<void>;
};

const actors = new Map<string, Actor>();

function actorFor(userId: string, organizationId: string | null, workspaceId: string | null): Actor {
  const actor: Actor = { userId, organizationId, workspaceId, roleIds: [], isSuper: false, isOrgAdmin: false, canInvite: false, sessionId: `test-${userId}` };
  actors.set(userId, actor);
  return actor;
}

const createdUsers: string[] = [];
const createdWorkspaces: string[] = [];

/** Each test tenant is a throwaway workspace inside the deployment's single live organization. */
async function seedTenant(db: pg.Pool, label: string): Promise<Tenant> {
  const org = await db.query<{ id: string }>(`SELECT id FROM core_organizations WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1`);
  if (!org.rows[0]) throw new Error('supply integration tests need an existing organization');
  const organizationId = org.rows[0].id;
  await db.query(
    `INSERT INTO billing_subscriptions (
       id, organization_id, plan_id, status, source, current_period_start, current_period_end, complimentary_until
     ) VALUES (gen_random_uuid(), $1, 'enterprise', 'active', 'complimentary', now(), now() + interval '30 days', now() + interval '30 days')
     ON CONFLICT (organization_id) DO UPDATE
       SET plan_id = 'enterprise', status = 'active', source = 'complimentary',
           current_period_end = now() + interval '30 days', complimentary_until = now() + interval '30 days', updated_at = now()`,
    [organizationId],
  );
  const workspaceId = randomUUID();
  const stamp = randomUUID().slice(0, 8);
  const mkUser = async (name: string) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO core_users (id, email, password_hash, first_name, last_name, password_changed_at) VALUES ($1,$2,'x',$3,'Tester',now())`,
      [id, `e2e-${label}-${name}-${stamp}@supply.test`, `${label}-${name}`],
    );
    createdUsers.push(id);
    return id;
  };
  const adminId = await mkUser('admin');
  const approverId = await mkUser('approver');
  const employeeUserId = await mkUser('employee');
  await db.query(`UPDATE core_users SET organization_id = $1 WHERE id = ANY($2::uuid[])`, [organizationId, [adminId, approverId, employeeUserId]]);
  await db.query(`INSERT INTO core_workspaces (id, organization_id, name, slug) VALUES ($1,$2,'E2E supply test','e2e-supply-${stamp}')`, [workspaceId, organizationId]);
  createdWorkspaces.push(workspaceId);
  for (const [userId, role] of [[adminId, 'admin'], [approverId, 'admin'], [employeeUserId, 'member']] as const) {
    await db.query(`INSERT INTO core_members (workspace_id, user_id, role, seat_type) VALUES ($1,$2,$3,'full')`, [workspaceId, userId, role]);
  }
  await db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1,'scm')`, [workspaceId]);
  const mkEmployee = async (userId: string, first: string, managerId: string | null) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO peo_employees (id, organization_id, workspace_id, user_id, first_name, last_name, email, job_title, join_date, created_by, manager_id)
       VALUES ($1,$2,$3,$4,$5,'Tester',$6,'Engineer',current_date,$7,$8)`,
      [id, organizationId, workspaceId, userId, first, `emp-${first}-${stamp}@supply.test`, adminId, managerId],
    );
    return id;
  };
  const approverEmp = await mkEmployee(approverId, 'Manager', null);
  const adminEmp = await mkEmployee(adminId, 'Admin', approverEmp);
  const employeeEmp = await mkEmployee(employeeUserId, 'Employee', approverEmp);
  return {
    organizationId,
    workspaceId,
    admin: { userId: adminId, employeeId: adminEmp, actor: actorFor(adminId, organizationId, workspaceId) },
    approver: { userId: approverId, employeeId: approverEmp, actor: actorFor(approverId, organizationId, workspaceId) },
    employee: { userId: employeeUserId, employeeId: employeeEmp, actor: actorFor(employeeUserId, organizationId, workspaceId) },
  };
}

/** Creates an org-less core account the way the supplier portal does, linked to a vendor. */
export async function seedVendorUser(h: Harness, tenant: Tenant, vendorId: string): Promise<TestUser> {
  const id = randomUUID();
  await h.admin.query(`INSERT INTO core_users (id, email, password_hash, first_name, last_name, password_changed_at) VALUES ($1,$2,'x','Vendor','User',now())`, [
    id,
    `e2e-vendor-${id.slice(0, 8)}@supply.test`,
  ]);
  createdUsers.push(id);
  await h.admin.query(
    `INSERT INTO scm_vendor_users (id, workspace_id, vendor_id, user_id, email, name, role, status) VALUES ($1,$2,$3,$4,$5,'Vendor User','admin','active')`,
    [randomUUID(), tenant.workspaceId, vendorId, id, `e2e-vendor-${id.slice(0, 8)}@supply.test`],
  );
  return { userId: id, employeeId: null, actor: actorFor(id, null, null) };
}

/** Removes everything the test workspaces and users created, including append-only ledger/audit rows. */
async function cleanup(db: pg.Pool) {
  const ws = [...createdWorkspaces];
  const users = [...createdUsers];
  if (ws.length === 0 && users.length === 0) return;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL session_replication_role = replica`);
    const wsTables = (
      await client.query<{ t: string }>(
        `SELECT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
          WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id' AND t.table_type = 'BASE TABLE'`,
      )
    ).rows.map((r) => r.t);
    // Child tables (lines, steps, versions…) are keyed through a parent that carries workspace_id.
    const children = await client.query<{ child: string; col: string; parent: string }>(
      `SELECT cl.relname AS child, a.attname AS col, pl.relname AS parent
         FROM pg_constraint k
         JOIN pg_class cl ON cl.oid = k.conrelid JOIN pg_class pl ON pl.oid = k.confrelid
         JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
        WHERE k.contype = 'f' AND array_length(k.conkey, 1) = 1
          AND NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = cl.relname AND c.column_name = 'workspace_id')
          AND EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = pl.relname AND c.column_name = 'workspace_id')
          AND pl.relname <> 'core_workspaces'`,
    );
    for (const c of children.rows) {
      await client.query(`DELETE FROM "${c.child}" WHERE "${c.col}" IN (SELECT id FROM "${c.parent}" WHERE workspace_id = ANY($1::uuid[]))`, [ws]);
    }
    for (const t of wsTables) {
      if (t !== 'core_workspaces') await client.query(`DELETE FROM "${t}" WHERE workspace_id = ANY($1::uuid[])`, [ws]);
    }
    await client.query(`DELETE FROM core_workspaces WHERE id = ANY($1::uuid[])`, [ws]);
    const userRefs = (
      await client.query<{ t: string; col: string }>(
        `SELECT cl.relname AS t, a.attname AS col FROM pg_constraint k JOIN pg_class cl ON cl.oid = k.conrelid
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
          WHERE k.contype = 'f' AND k.confrelid = 'core_users'::regclass AND array_length(k.conkey, 1) = 1
            AND cl.relname NOT IN ('core_users','core_organizations')`,
      )
    ).rows;
    for (const u of userRefs) await client.query(`DELETE FROM "${u.t}" WHERE "${u.col}" = ANY($1::uuid[])`, [users]);
    await client.query(`DELETE FROM core_users WHERE id = ANY($1::uuid[])`, [users]);
    await client.query('COMMIT');
    createdWorkspaces.length = 0;
    createdUsers.length = 0;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function statusOf(error: unknown): number {
  if (error instanceof AppError) return error.statusCode;
  if (error instanceof Error && error.name === 'ZodError') return 422;
  return 500;
}

export async function createHarness(): Promise<Harness> {
  if (!appUrl) throw new Error('DATABASE_URL is required for supply integration tests');
  const admin = new pg.Pool({ connectionString: adminUrl, max: 4 });
  const sql = new PgUnitOfWork(appUrl, silentLogger);
  const previousSubscription = (
    await admin.query(`SELECT * FROM billing_subscriptions WHERE organization_id = (
      SELECT id FROM core_organizations WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1
    )`)
  ).rows[0] as Record<string, unknown> | undefined;
  let tenant: Tenant;
  let other: Tenant;
  try {
    tenant = await seedTenant(admin, 'a');
    other = await seedTenant(admin, 'b');
  } catch (error) {
    await cleanup(admin);
    await admin.end();
    throw error;
  }

  const mails: MailMessage[] = [];
  const outbox = { enqueue: async () => undefined, flush: async () => undefined } as unknown as OutboxRelay;
  // Mirrors the seeded Employee system role: self-service only, no Supply module grants.
  const grants = new Map<string, Record<string, number>>([
    [tenant.employee.userId, { 'people.my-resources': 300 }],
    [other.employee.userId, { 'people.my-resources': 300 }],
  ]);
  const permissions = {
    levelFor: async (actor: Actor, slug: string) => grants.get(actor.userId)?.[slug] ?? 0,
    levelsForUser: async (actor: Actor) => grants.get(actor.userId) ?? {},
  } as unknown as PermissionService;
  const permit = { require: () => ({ handler: (_req: Request, _res: Response, next: NextFunction) => next() }) } as unknown as RequirePermissionFactory;
  const files = new PeopleFileStore(createObjectStore({ driver: 'local', localRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'supply-e2e-')) }));

  const orm = createDataSource(appUrl);
  await orm.initialize();
  const supply = createSupplyModule({
    orm,
    sql,
    permit,
    requireAuth: new RequireAuthMiddleware(),
    permissions,
    outbox,
    files,
    mailer: { send: async (m) => void mails.push(m) },
    logger: silentLogger,
    frontendUrl: 'http://localhost:3000',
    identity: { users: {} as never, hasher: {} as never, auth: {} as never, clock: { now: () => new Date() } as never },
  });

  const manufacturing = createManufacturingModule({
    sql,
    permit,
    requireAuth: new RequireAuthMiddleware(),
    permissions,
    logger: silentLogger,
    approvals: supply.approvals,
    notifier: supply.notifier,
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.header('x-test-user');
    req.context = { requestId: randomUUID(), organizationId: null, workspaceId: null, entityId: null, actor: id ? (actors.get(id) ?? null) : null };
    next();
  });
  for (const m of [...supply.mounts, ...manufacturing.mounts]) app.use(m.path, m.router);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = statusOf(error);
    const e = error as { code?: string; message?: string; details?: unknown; issues?: unknown };
    res.status(status).json({ code: e.code ?? null, message: e.message ?? String(error), details: e.details ?? e.issues ?? null });
  });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const api: Harness['api'] = async (user, method, url, body, headers = {}) => {
    const res = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'x-test-user': user.userId, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* binary or text body */
    }
    return { status: res.status, body: parsed as never, headers: res.headers };
  };
  const ws = (t: Tenant, rest: string) => `/api/v1/workspaces/${t.workspaceId}/supply${rest}`;
  const mfg = (t: Tenant, rest: string) => `/api/v1/workspaces/${t.workspaceId}/manufacturing${rest}`;

  /** Approves every pending step for an entity, acting as whichever seeded user is assigned. */
  const approveAll = async (t: Tenant, entityId: string) => {
    let decided = 0;
    for (let guard = 0; guard < 10; guard++) {
      const pending = await admin.query<{ requestId: string; userId: string }>(
        `SELECT a.request_id AS "requestId", a.user_id AS "userId" FROM core_approval_step_approvers a
           JOIN core_approval_steps s ON s.id = a.step_id AND s.status = 'pending'
           JOIN core_approval_requests r ON r.id = a.request_id AND r.status = 'pending'
          WHERE r.workspace_id = $1 AND r.entity_id = $2 AND a.status = 'pending' LIMIT 1`,
        [t.workspaceId, entityId],
      );
      const row = pending.rows[0];
      if (!row) return decided;
      const user = [t.admin, t.approver, t.employee].find((u) => u.userId === row.userId);
      if (!user) throw new Error(`approval assigned to unknown user ${row.userId}`);
      const res = await api(user, 'POST', `/api/v1/workspaces/${t.workspaceId}/approvals/requests/${row.requestId}/decide`, { decision: 'approve' });
      if (res.status !== 200) throw new Error(`approve failed ${res.status} ${JSON.stringify(res.body)}`);
      decided++;
    }
    return decided;
  };

  return {
    baseUrl,
    sql,
    admin,
    tenant,
    other,
    mails,
    api,
    ws,
    mfg,
    approveAll,
    tick: (workspaceIds) => supply.tick(workspaceIds),
    grant: (user, levels) => {
      const before = grants.get(user.userId);
      grants.set(user.userId, levels);
      return () => (before ? grants.set(user.userId, before) : grants.delete(user.userId));
    },
    close: async () => {
      supply.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanup(admin);
      if (previousSubscription) {
        await admin.query(
          `UPDATE billing_subscriptions
              SET plan_id = $2, pending_plan_id = $3, status = $4, source = $5, trial_ends_at = $6,
                  current_period_start = $7, current_period_end = $8, grace_ends_at = $9,
                  complimentary_until = $10, canceled_at = $11, updated_at = now()
            WHERE organization_id = $1`,
          [
            previousSubscription.organization_id,
            previousSubscription.plan_id,
            previousSubscription.pending_plan_id,
            previousSubscription.status,
            previousSubscription.source,
            previousSubscription.trial_ends_at,
            previousSubscription.current_period_start,
            previousSubscription.current_period_end,
            previousSubscription.grace_ends_at,
            previousSubscription.complimentary_until,
            previousSubscription.canceled_at,
          ],
        );
      }
      await admin.end();
      await orm.destroy();
      await PgPoolSingleton.close();
    },
  };
}
