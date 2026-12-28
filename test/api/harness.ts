import 'reflect-metadata';

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { Express } from 'express';
import pg from 'pg';

import type { RedisClient } from '../../src/cache/redis-client.js';
import type { PlatformBootstrap } from '../../src/catalog/platform-bootstrap.js';
import { CompositionRoot } from '../../src/composition/root.js';
import type { Database } from '../../src/database/database.js';
import { ConsoleMailer } from '../../src/mail/console-mailer.js';
import { NodemailerMailer } from '../../src/mail/nodemailer-mailer.js';
import type { Platform } from '../../src/platform/facade.js';
import { MailOutbox } from '../../src/recruit/infra/mail-outbox.js';
import type { Lifecycle } from '../../src/platform/observability/lifecycle.js';
import type { MailMessage } from '../../src/ports/mailer.port.js';
import { Argon2PasswordHasher } from '../../src/security/argon2-password-hasher.js';
import { cleanupApiTestData, TEST_EMAIL_DOMAIN, TEST_SLUG_PREFIX } from './cleanup.js';
import { useTestDatabase } from '../test-database.js';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
useTestDatabase();

// Tests must never reach a real inbox: without SMTP credentials the app falls back to the console mailer.
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;

/** Products enabled on seeded workspaces; `mfg` is left out so the suite runs before the manufacturing migration. */
export const SEEDED_PRODUCTS = ['aut', 'wrk', 'crm', 'peo', 'svc', 'fin', 'ins', 'scm'];

/** Password every seeded user signs in with. */
export const TEST_PASSWORD = 'Api-e2e-Passw0rd!';

export type TestUser = {
  id: string;
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
};

export type ApiResponse<T = any> = { status: number; body: T; headers: Headers; text: string };

export type Client = {
  get: <T = any>(url: string, headers?: Record<string, string>) => Promise<ApiResponse<T>>;
  delete: <T = any>(url: string, headers?: Record<string, string>) => Promise<ApiResponse<T>>;
  post: <T = any>(url: string, body?: unknown, headers?: Record<string, string>) => Promise<ApiResponse<T>>;
  patch: <T = any>(url: string, body?: unknown, headers?: Record<string, string>) => Promise<ApiResponse<T>>;
  put: <T = any>(url: string, body?: unknown, headers?: Record<string, string>) => Promise<ApiResponse<T>>;
};

export type SeedUserOptions = {
  label: string;
  /** System role slugs to assign (e.g. `admin`, `member`). */
  roles?: string[];
  /** Workspaces to join and the membership role in each. */
  memberships?: { workspaceId: string; role: 'admin' | 'member' }[];
  /** Attach to the deployment's organization (default true). */
  inOrganization?: boolean;
  platformOwner?: boolean;
  emailVerified?: boolean;
  loginEnabled?: boolean;
  password?: string;
  /** Sign in through `/auth/login` after seeding (default true). */
  login?: boolean;
};

export type Harness = {
  baseUrl: string;
  db: pg.Pool;
  organizationId: string;
  /** Workspace every seeded user belongs to. */
  workspaceId: string;
  /** Second workspace in the same organization that only `admin` belongs to. */
  otherWorkspaceId: string;
  /** Org admin (`admin` system role, workspace admin). Bypasses nav permission checks. */
  admin: TestUser;
  /** Plain employee (`member` system role, workspace member). Subject to nav permission checks. */
  member: TestUser;
  /** Org member who is not a member of `workspaceId`. */
  outsider: TestUser;
  mails: MailMessage[];
  /** Unauthenticated client. */
  anon: Client;
  as: (user: TestUser | string) => Client;
  seedUser: (options: SeedUserOptions) => Promise<TestUser>;
  seedWorkspace: (label: string) => Promise<string>;
  login: (email: string, password: string) => Promise<ApiResponse>;
  /** Id of a built-in catalog option, e.g. `option('status', 'active')`. */
  option: (kind: string, code: string) => Promise<string>;
  /** Most recent mail sent to an address. */
  lastMailTo: (email: string) => MailMessage | undefined;
  uniqueEmail: (label: string) => string;
  uniqueSlug: (label: string) => string;
  close: () => Promise<void>;
};

const mails: MailMessage[] = [];
ConsoleMailer.prototype.send = async function send(message: MailMessage) {
  mails.push(message);
};
NodemailerMailer.prototype.send = async function send(message: MailMessage) {
  mails.push(message);
};
// Outbox rows are drained by any server on the same database (e.g. a running dev server with real SMTP).
MailOutbox.prototype.enqueue = async function enqueue(_tx, mail) {
  mails.push({ to: mail.to, subject: mail.subject, text: mail.text, html: mail.html ?? undefined });
  return randomUUID();
};

type RootInternals = {
  server: {
    app: { instance: Express };
    database: Database;
    redis: RedisClient;
    platform: Platform;
    platformBootstrap: PlatformBootstrap;
    lifecycle: Lifecycle | null;
  };
  objectStore: { ensureReady: () => Promise<void> };
  automationScheduler: { start: () => void; stop: () => void };
};

async function parse(res: Response): Promise<ApiResponse> {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body, headers: res.headers, text };
}

export async function createHarness(): Promise<Harness> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required for API tests');
  const db = new pg.Pool({ connectionString: process.env.MIGRATE_DATABASE_URL ?? databaseUrl, max: 4 });
  await cleanupApiTestData(db);

  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zinx-api-e2e-'));
  const root = CompositionRoot.bootstrap({
    ...process.env,
    NODE_ENV: 'test',
    PAYU_STUB: 'true',
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'fatal',
    STORAGE_DRIVER: 'local',
    LOCAL_STORAGE_ROOT: storageRoot,
  }) as unknown as RootInternals;
  const { server: internals, objectStore, automationScheduler } = root;
  await internals.database.assertConnected();
  await internals.platformBootstrap.ensure();
  await internals.redis.tryConnect();
  await internals.platform.connect();
  await objectStore.ensureReady();
  automationScheduler.start();
  internals.lifecycle?.markReady();

  const http: HttpServer = internals.app.instance.listen(0);
  await new Promise<void>((resolve) => http.once('listening', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const request = async (token: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const multipart = body instanceof FormData;
    const res = await fetch(`${baseUrl}${url}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined || multipart ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
    });
    return parse(res);
  };
  const client = (token: string | null): Client => ({
    get: (url, headers) => request(token, 'GET', url, undefined, headers),
    delete: (url, headers) => request(token, 'DELETE', url, undefined, headers),
    post: (url, body, headers) => request(token, 'POST', url, body ?? {}, headers),
    patch: (url, body, headers) => request(token, 'PATCH', url, body ?? {}, headers),
    put: (url, body, headers) => request(token, 'PUT', url, body ?? {}, headers),
  });

  const org = await db.query<{ id: string }>(`SELECT id FROM core_organizations WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1`);
  if (!org.rows[0]) throw new Error('API tests need the deployment organization (start the server once to seed it)');
  const organizationId = org.rows[0].id;
  const previousSubscription = (
    await db.query(`SELECT * FROM billing_subscriptions WHERE organization_id = $1`, [organizationId])
  ).rows[0] as Record<string, unknown> | undefined;
  await db.query(
    `INSERT INTO billing_subscriptions (
       id, organization_id, plan_id, status, source, current_period_start, current_period_end
     ) VALUES (gen_random_uuid(), $1, 'enterprise', 'active', 'complimentary', now(), now() + interval '30 days')
     ON CONFLICT (organization_id) DO UPDATE
       SET plan_id = 'enterprise', status = 'active', source = 'complimentary',
           current_period_start = now(), current_period_end = now() + interval '30 days',
           trial_ends_at = NULL, complimentary_until = now() + interval '30 days',
           grace_ends_at = NULL, pending_plan_id = NULL, updated_at = now()`,
    [organizationId],
  );

  const stamp = randomUUID().slice(0, 8);
  let counter = 0;
  const uniqueEmail = (label: string) => `${label}-${stamp}-${++counter}@${TEST_EMAIL_DOMAIN}`;
  const uniqueSlug = (label: string) => `${TEST_SLUG_PREFIX}${label}-${stamp}-${++counter}`;

  const hasher = new Argon2PasswordHasher({ info() {}, warn() {}, error() {} });
  const hashes = new Map<string, string>();
  const hashFor = async (password: string) => {
    const cached = hashes.get(password);
    if (cached) return cached;
    const hashed = await hasher.hash(password);
    hashes.set(password, hashed);
    return hashed;
  };

  const login = (email: string, password: string) => request(null, 'POST', '/api/v1/auth/login', { email, password });

  const seedWorkspace = async (label: string) => {
    const id = randomUUID();
    await db.query(`INSERT INTO core_workspaces (id, organization_id, name, slug) VALUES ($1,$2,$3,$4)`, [
      id,
      organizationId,
      `E2E ${label}`,
      uniqueSlug(label),
    ]);
    await db.query(
      `INSERT INTO core_workspace_products (workspace_id, product_key)
       SELECT $1, k FROM unnest($2::text[]) AS k ON CONFLICT DO NOTHING`,
      [id, SEEDED_PRODUCTS],
    );
    return id;
  };

  const seedUser = async (o: SeedUserOptions): Promise<TestUser> => {
    const id = randomUUID();
    const email = uniqueEmail(o.label);
    const password = o.password ?? TEST_PASSWORD;
    const memberships = o.memberships ?? [];
    await db.query(
      `INSERT INTO core_users (id, email, password_hash, first_name, last_name, password_changed_at, email_verified_at,
                               organization_id, last_workspace_id, is_platform_owner, login_enabled)
       VALUES ($1,$2,$3,$4,'Tester',now(),$5,$6,$7,$8,$9)`,
      [
        id,
        email,
        await hashFor(password),
        o.label,
        o.emailVerified === false ? null : new Date(),
        o.inOrganization === false ? null : organizationId,
        memberships[0]?.workspaceId ?? null,
        o.platformOwner ?? false,
        o.loginEnabled ?? true,
      ],
    );
    for (const slug of o.roles ?? []) {
      const role = await db.query(
        `INSERT INTO core_user_roles (user_id, role_id)
         SELECT $1, id FROM core_roles WHERE slug = $2 AND organization_id IS NULL AND deleted_at IS NULL`,
        [id, slug],
      );
      if (role.rowCount !== 1) throw new Error(`system role ${slug} is missing`);
    }
    for (const m of memberships) {
      await db.query(`INSERT INTO core_members (workspace_id, user_id, role, seat_type) VALUES ($1,$2,$3,'full')`, [m.workspaceId, id, m.role]);
    }
    const user: TestUser = { id, email, password, accessToken: '', refreshToken: '' };
    if (o.login !== false) {
      const res = await login(email, password);
      if (res.status !== 200) throw new Error(`login for seeded ${o.label} failed: ${res.status} ${res.text}`);
      user.accessToken = res.body.accessToken;
      user.refreshToken = res.body.refreshToken;
    }
    return user;
  };

  let workspaceId: string;
  let otherWorkspaceId: string;
  let admin: TestUser;
  let member: TestUser;
  let outsider: TestUser;
  try {
    workspaceId = await seedWorkspace('main');
    otherWorkspaceId = await seedWorkspace('other');
    admin = await seedUser({
      label: 'admin',
      roles: ['admin'],
      memberships: [
        { workspaceId, role: 'admin' },
        { workspaceId: otherWorkspaceId, role: 'admin' },
      ],
    });
    member = await seedUser({ label: 'member', roles: ['member'], memberships: [{ workspaceId, role: 'member' }] });
    outsider = await seedUser({ label: 'outsider', roles: ['member'], memberships: [{ workspaceId: otherWorkspaceId, role: 'member' }] });
  } catch (error) {
    automationScheduler.stop();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await cleanupApiTestData(db);
    await db.end();
    throw error;
  }

  return {
    baseUrl,
    db,
    organizationId,
    workspaceId,
    otherWorkspaceId,
    admin,
    member,
    outsider,
    mails,
    anon: client(null),
    as: (user) => client(typeof user === 'string' ? user : user.accessToken),
    seedUser,
    seedWorkspace,
    login,
    option: async (kind, code) => {
      const row = await db.query<{ id: string }>(
        `SELECT id FROM cfg_options WHERE organization_id IS NULL AND deleted_at IS NULL AND kind = $1 AND code = $2`,
        [kind, code],
      );
      if (!row.rows[0]) throw new Error(`no default ${kind} option ${code}`);
      return row.rows[0].id;
    },
    lastMailTo: (email) => [...mails].reverse().find((m) => m.to.toLowerCase() === email.toLowerCase()),
    uniqueEmail,
    uniqueSlug,
    close: async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await cleanupApiTestData(db);
      if (previousSubscription) {
        await db.query(
          `UPDATE billing_subscriptions
              SET plan_id = $2, pending_plan_id = $3, status = $4, source = $5, trial_ends_at = $6,
                  current_period_start = $7, current_period_end = $8, grace_ends_at = $9,
                  complimentary_until = $10, canceled_at = $11, updated_at = now()
            WHERE organization_id = $1`,
          [
            organizationId,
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
      await db.end();
      automationScheduler.stop();
      await internals.platform.close();
      await internals.redis.close();
      await internals.database.close();
    },
  };
}

/** Pulls the 6-digit code out of an OTP email. */
export function otpFrom(mail: MailMessage | undefined): string {
  const code = mail?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error(`no OTP in mail: ${mail?.text ?? '(none)'}`);
  return code;
}
