import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import type { Request } from 'express';

import type { Logger } from '../../common/logger.js';
import type { UnitOfWork } from '../sql/unit-of-work.js';
import { redactBody, redactValue } from './redact.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type ServerLogLevel = 'info' | 'warn' | 'error';

function uuidOrNull(value: string | null | undefined): string | null {
  return value && UUID.test(value) ? value : null;
}

function pathOf(req: Request): string {
  return (req.originalUrl || req.url || '').split('?')[0] ?? '';
}

function workspaceFrom(req: Request): string | null {
  const path = req.originalUrl || req.url || '';
  const match = path.match(/\/workspaces\/([0-9a-f-]{36})/i) ?? path.match(/\/w\/([0-9a-f-]{36})/i);
  return uuidOrNull(match?.[1] ?? req.context?.workspaceId ?? null);
}

function shouldSkip(req: Request): boolean {
  if (req.method === 'OPTIONS' || req.method === 'HEAD') return true;
  const path = pathOf(req);
  if (path === '/health' || path.startsWith('/health/') || path === '/metrics') return true;
  if (path.includes('/notifications/stream') || path.endsWith('/stream')) return true;
  // Shell polling would otherwise fill the server trail with identical 304s.
  if (req.method === 'GET' && (path === '/api/v1/notifications' || path.endsWith('/notifications'))) return true;
  // The logs viewer polls itself; recording those reads would bury the trail it is showing.
  if (req.method === 'GET' && (path.includes('/settings/logs') || path.endsWith('/settings/activity'))) return true;
  return false;
}

function levelFor(status: number): ServerLogLevel {
  if (status >= 500) return 'error';
  if (status >= 400) return 'warn';
  return 'info';
}

const persisting = new AsyncLocalStorage<boolean>();

export class LogStore {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly logger: Logger,
  ) {}

  captureHttp(req: Request, status: number, durationMs: number): void {
    if (shouldSkip(req) || persisting.getStore()) return;
    const path = pathOf(req);
    const workspaceId = workspaceFrom(req);
    const organizationId = uuidOrNull(req.context?.organizationId ?? null);
    const actorId = uuidOrNull(req.context?.actor?.userId ?? null);
    const requestId = req.context?.requestId ?? null;
    const ip = req.ip ?? null;
    const level = levelFor(status);
    const message = `${req.method} ${path} ${status}`;
    const body = MUTATING.has(req.method) ? redactBody(req.body) : null;

    void this.write(async () => {
      await this.insertServer({
        organizationId,
        workspaceId,
        actorId,
        level,
        source: 'http',
        method: req.method,
        path,
        status,
        durationMs,
        requestId,
        ip,
        message,
        metadata: {
          query: redactValue(req.query),
          ...(body ? { body } : {}),
          userAgent: req.get('user-agent') ?? null,
        },
      });

      if (MUTATING.has(req.method)) {
        await this.insertAudit({
          organizationId,
          workspaceId,
          actorId,
          action: `http.${req.method.toLowerCase()}`,
          summary: `${req.method} ${path}`,
          method: req.method,
          path,
          status,
          ip,
          userAgent: req.get('user-agent') ?? null,
          requestId,
          metadata: {
            status,
            durationMs,
            ...(body ? { body } : {}),
          },
        });
      }
    });
  }

  captureApp(level: ServerLogLevel, fields: Record<string, unknown>, message: string): void {
    if (persisting.getStore() || message === 'log persist failed') return;
    const workspaceId = uuidOrNull(typeof fields.workspaceId === 'string' ? fields.workspaceId : null);
    const organizationId = uuidOrNull(typeof fields.organizationId === 'string' ? fields.organizationId : null);
    const actorId = uuidOrNull(typeof fields.actorId === 'string' ? fields.actorId : typeof fields.userId === 'string' ? fields.userId : null);
    void this.write(async () => {
      await this.insertServer({
        organizationId,
        workspaceId,
        actorId,
        level,
        source: 'app',
        method: typeof fields.method === 'string' ? fields.method : null,
        path: typeof fields.path === 'string' ? fields.path : null,
        status: typeof fields.status === 'number' ? fields.status : null,
        durationMs: typeof fields.ms === 'number' ? fields.ms : null,
        requestId: typeof fields.requestId === 'string' ? fields.requestId : null,
        ip: null,
        message,
        metadata: redactValue(fields) as Record<string, unknown>,
      });
    });
  }

  private async write(work: () => Promise<void>): Promise<void> {
    await persisting.run(true, async () => {
      try {
        await work();
      } catch (error) {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'log persist failed',
        );
      }
    });
  }

  private async insertServer(row: {
    organizationId: string | null;
    workspaceId: string | null;
    actorId: string | null;
    level: ServerLogLevel;
    source: 'http' | 'app' | 'job';
    method: string | null;
    path: string | null;
    status: number | null;
    durationMs: number | null;
    requestId: string | null;
    ip: string | null;
    message: string;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    await this.sql.run(async (tx) => {
      await tx.query(
        `INSERT INTO core_server_logs (
           id, organization_id, workspace_id, actor_id, level, source, method, path, status,
           duration_ms, request_id, ip, message, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
        [
          randomUUID(),
          row.organizationId,
          row.workspaceId,
          row.actorId,
          row.level,
          row.source,
          row.method,
          row.path,
          row.status,
          row.durationMs,
          row.requestId,
          row.ip,
          row.message.slice(0, 500),
          JSON.stringify(row.metadata ?? {}),
        ],
      );
    });
  }

  private async insertAudit(row: {
    organizationId: string | null;
    workspaceId: string | null;
    actorId: string | null;
    action: string;
    summary: string;
    method: string | null;
    path: string | null;
    status: number | null;
    ip: string | null;
    userAgent: string | null;
    requestId: string | null;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    await this.sql.run(async (tx) => {
      await tx.query(
        `INSERT INTO core_audit_logs (
           id, organization_id, workspace_id, actor_id, action, summary, method, path, status,
           ip, user_agent, request_id, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
        [
          randomUUID(),
          row.organizationId,
          row.workspaceId,
          row.actorId,
          row.action,
          row.summary.slice(0, 500),
          row.method,
          row.path,
          row.status,
          row.ip,
          row.userAgent,
          row.requestId,
          JSON.stringify(row.metadata ?? {}),
        ],
      );
    });
  }
}
