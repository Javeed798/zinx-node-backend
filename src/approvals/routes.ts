import { randomUUID } from 'node:crypto';

import { type Request, Router } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../controllers/people/leave-parse.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { PeopleAccess } from '../services/people/people-access.js';
import type { ApprovalEngine } from './engine.js';

const conditionSchema = z.object({
  field: z.string().trim().min(1).max(80),
  op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'nin', 'exists', 'truthy']),
  value: z.unknown().optional(),
});

const approverSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('manager') }),
  z.object({ type: z.literal('skip_manager') }),
  z.object({ type: z.literal('workspace_admin') }),
  z.object({ type: z.literal('user'), value: z.string().uuid() }),
  z.object({ type: z.literal('role'), value: z.string().trim().min(1).max(80) }),
  z.object({
    type: z.literal('permission'),
    value: z.string().trim().min(1).max(120),
    level: z.union([z.literal(100), z.literal(300), z.literal(500), z.literal(800), z.literal(1000)]).optional(),
  }),
]);

const stepSchema = z.object({
  name: z.string().trim().min(1).max(120),
  mode: z.enum(['any', 'all']).optional(),
  approvers: z.array(approverSchema).min(1).max(10),
  slaHours: z.number().int().min(1).max(24 * 60).nullable().optional(),
  escalateTo: z.array(approverSchema).max(10).nullable().optional(),
  when: z.array(conditionSchema).max(10).optional(),
});

const policyBody = z.object({
  entityType: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  priority: z.number().int().min(0).max(10_000).default(100),
  conditions: z.array(conditionSchema).max(20).default([]),
  steps: z.array(stepSchema).max(10),
  isActive: z.boolean().default(true),
});

const decideBody = z.object({
  decision: z.enum(['approve', 'reject', 'return']),
  comment: z.string().trim().max(4000).nullable().optional(),
});
const delegateBody = z.object({ userId: z.string().uuid(), comment: z.string().trim().max(2000).nullable().optional() });
const commentBody = z.object({ comment: z.string().trim().min(1).max(4000) });
const delegationBody = z
  .object({
    delegateId: z.string().uuid(),
    entityType: z.string().trim().max(60).nullable().optional(),
    startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().trim().max(1000).nullable().optional(),
  })
  .refine((v) => v.endsOn >= v.startsOn, { message: 'End date must be on or after start date', path: ['endsOn'] });
const inboxQuery = z.object({
  status: z.enum(['pending', 'decided', 'mine']).default('pending'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  /** Restricts the inbox to one product's types, e.g. `scm.`. */
  entityPrefix: z.string().regex(/^[a-z_]+\.?$/).optional(),
});
const countQuery = z.object({ entityPrefix: z.string().regex(/^[a-z_]+\.?$/).optional() });
const entityQuery = z.object({ entityType: z.string().trim().min(1).max(60), entityId: z.string().uuid() });

export type ApprovalRouteDeps = {
  sql: UnitOfWork;
  engine: ApprovalEngine;
  people: PeopleAccess;
  permissions: PermissionService;
  requireAuth: RequireAuthMiddleware;
};

/** `/api/v1/workspaces/:workspaceId/approvals` — the shared approvals inbox. */
export function createApprovalRouter(deps: ApprovalRouteDeps): Router {
  const { sql, engine, people, permissions } = deps;
  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);

  const member = (req: Request, tx: Parameters<Parameters<UnitOfWork['read']>[0]>[0]) =>
    people.scope(tx, actorOf(req), workspaceParam(req), 'supply.approvals');

  const canManage = async (req: Request, privileged: boolean, entityType: string) => {
    if (privileged) return true;
    const slug = engine.registration(entityType).manageSlug;
    const level = await permissions.levelFor(actorOf(req), slug);
    return level >= AccessLevel.UPDATE;
  };

  r.get('/types', async (req, res) => {
    await sql.read((tx) => member(req, tx));
    res.json({ items: engine.registrations() });
  });

  r.get('/inbox', async (req, res) => {
    const query = parse(inboxQuery, req.query);
    const result = await sql.read(async (tx) => {
      const scope = await member(req, tx);
      return engine.inbox(tx, scope.workspaceId, scope.userId, query.status, query.pageSize, (query.page - 1) * query.pageSize, query.entityPrefix ?? null);
    });
    res.json({ items: result.items, total: result.total, page: query.page, pageSize: query.pageSize });
  });

  r.get('/inbox/count', async (req, res) => {
    const { entityPrefix } = parse(countQuery, req.query);
    const count = await sql.read(async (tx) => {
      const scope = await member(req, tx);
      const rows = await tx.query<{ n: number }>(
        `SELECT count(DISTINCT a.request_id)::int AS n FROM core_approval_step_approvers a
           JOIN core_approval_steps s ON s.id = a.step_id AND s.status = 'pending'
           JOIN core_approval_requests q ON q.id = a.request_id AND q.status = 'pending' AND q.workspace_id = $1
          WHERE a.user_id = $2 AND a.status = 'pending' AND ($3::text IS NULL OR left(q.entity_type, length($3)) = $3)`,
        [scope.workspaceId, scope.userId, entityPrefix ?? null],
      );
      return rows[0]?.n ?? 0;
    });
    res.json({ count });
  });

  r.get('/history', async (req, res) => {
    const query = parse(entityQuery, req.query);
    const items = await sql.read(async (tx) => {
      const scope = await member(req, tx);
      const owned = await tx.query<{ ok: boolean }>(
        `SELECT true AS ok FROM core_approval_requests WHERE entity_type = $1 AND entity_id = $2 AND workspace_id = $3 LIMIT 1`,
        [query.entityType, query.entityId, scope.workspaceId],
      );
      if (owned.length === 0) return [];
      return engine.historyFor(tx, query.entityType, query.entityId, scope.userId);
    });
    res.json({ items });
  });

  r.get('/requests/:id', async (req, res) => {
    const detail = await sql.read(async (tx) => {
      const scope = await member(req, tx);
      const found = await engine.detail(tx, idParam(req), scope.userId);
      if (found.workspaceId !== scope.workspaceId) throw new NotFoundError('Approval', idParam(req));
      return found;
    });
    res.json(detail);
  });

  r.post('/requests/:id/decide', async (req, res) => {
    const body = parse(decideBody, req.body);
    const result = await sql.run(async (tx) => {
      const scope = await member(req, tx);
      const request = await engine.requireRequest(tx, idParam(req), false);
      if (request.workspaceId !== scope.workspaceId) throw new NotFoundError('Approval', idParam(req));
      return engine.decide(tx, scope.userId, scope.privileged, request.id, body.decision, body.comment ?? null);
    });
    res.json(result);
  });

  r.post('/requests/:id/delegate', async (req, res) => {
    const body = parse(delegateBody, req.body);
    await sql.run(async (tx) => {
      const scope = await member(req, tx);
      const request = await engine.requireRequest(tx, idParam(req), false);
      if (request.workspaceId !== scope.workspaceId) throw new NotFoundError('Approval', idParam(req));
      await engine.delegate(tx, scope.userId, request.id, body.userId, body.comment ?? null);
    });
    res.status(204).end();
  });

  r.post('/requests/:id/comment', async (req, res) => {
    const body = parse(commentBody, req.body);
    await sql.run(async (tx) => {
      const scope = await member(req, tx);
      const request = await engine.requireRequest(tx, idParam(req), false);
      if (request.workspaceId !== scope.workspaceId) throw new NotFoundError('Approval', idParam(req));
      await engine.comment(tx, scope.userId, request.id, body.comment);
    });
    res.status(204).end();
  });

  // --- Policies ---------------------------------------------------------------
  r.get('/policies', async (req, res) => {
    const entityType = typeof req.query.entityType === 'string' ? req.query.entityType : null;
    const items = await sql.run(async (tx) => {
      const scope = await member(req, tx);
      const types = entityType ? [entityType] : engine.registrations().map((t) => t.entityType);
      for (const type of types) await engine.ensureDefaults(tx, scope.organizationId, scope.workspaceId, type);
      return tx.query(
        `SELECT id, entity_type AS "entityType", name, description, priority, conditions, steps,
                is_active AS "isActive", is_default AS "isDefault", updated_at AS "updatedAt"
           FROM core_approval_policies
          WHERE workspace_id = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR entity_type = $2)
          ORDER BY entity_type, priority, created_at`,
        [scope.workspaceId, entityType],
      );
    });
    res.json({ items });
  });

  r.post('/policies', async (req, res) => {
    const body = parse(policyBody, req.body);
    const created = await sql.run(async (tx) => {
      const scope = await member(req, tx);
      if (!(await canManage(req, scope.privileged, body.entityType))) {
        throw new AuthorizationError('APPROVAL_POLICY_FORBIDDEN', 'You cannot manage these approval policies');
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO core_approval_policies
           (id, organization_id, workspace_id, entity_type, name, description, priority, conditions, steps, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id, scope.organizationId, scope.workspaceId, body.entityType, body.name, body.description ?? null, body.priority,
          JSON.stringify(body.conditions), JSON.stringify(body.steps), body.isActive, scope.userId,
        ],
      );
      return { id };
    });
    res.status(201).json(created);
  });

  r.put('/policies/:id', async (req, res) => {
    const body = parse(policyBody, req.body);
    await sql.run(async (tx) => {
      const scope = await member(req, tx);
      if (!(await canManage(req, scope.privileged, body.entityType))) {
        throw new AuthorizationError('APPROVAL_POLICY_FORBIDDEN', 'You cannot manage these approval policies');
      }
      const rows = await tx.query<{ id: string }>(
        `UPDATE core_approval_policies
            SET name = $3, description = $4, priority = $5, conditions = $6, steps = $7, is_active = $8,
                is_default = false, updated_at = now()
          WHERE id = $1 AND workspace_id = $2 AND entity_type = $9 AND deleted_at IS NULL
          RETURNING id`,
        [
          idParam(req), scope.workspaceId, body.name, body.description ?? null, body.priority,
          JSON.stringify(body.conditions), JSON.stringify(body.steps), body.isActive, body.entityType,
        ],
      );
      if (rows.length === 0) throw new NotFoundError('Approval policy', idParam(req));
    });
    res.status(204).end();
  });

  r.delete('/policies/:id', async (req, res) => {
    await sql.run(async (tx) => {
      const scope = await member(req, tx);
      const rows = await tx.query<{ entityType: string }>(
        `SELECT entity_type AS "entityType" FROM core_approval_policies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [idParam(req), scope.workspaceId],
      );
      const policy = rows[0];
      if (!policy) throw new NotFoundError('Approval policy', idParam(req));
      if (!(await canManage(req, scope.privileged, policy.entityType))) {
        throw new AuthorizationError('APPROVAL_POLICY_FORBIDDEN', 'You cannot manage these approval policies');
      }
      const remaining = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM core_approval_policies WHERE workspace_id = $1 AND entity_type = $2 AND deleted_at IS NULL AND id <> $3`,
        [scope.workspaceId, policy.entityType, idParam(req)],
      );
      if ((remaining[0]?.n ?? 0) === 0) {
        throw new ValidationError({ policy: 'Keep at least one policy; deactivate steps instead of deleting the last one' });
      }
      await tx.query(`UPDATE core_approval_policies SET deleted_at = now(), updated_at = now() WHERE id = $1`, [idParam(req)]);
    });
    res.status(204).end();
  });

  // --- Out-of-office delegations ---------------------------------------------
  r.get('/delegations', async (req, res) => {
    const items = await sql.read(async (tx) => {
      const scope = await member(req, tx);
      return tx.query(
        `SELECT d.id, d.delegator_id AS "delegatorId", d.delegate_id AS "delegateId", d.entity_type AS "entityType",
                d.starts_on::text AS "startsOn", d.ends_on::text AS "endsOn", d.reason, d.is_active AS "isActive",
                trim(concat_ws(' ', a.first_name, a.last_name)) AS "delegatorName",
                trim(concat_ws(' ', b.first_name, b.last_name)) AS "delegateName"
           FROM core_approval_delegations d
           JOIN core_users a ON a.id = d.delegator_id JOIN core_users b ON b.id = d.delegate_id
          WHERE d.workspace_id = $1 AND ($3 OR d.delegator_id = $2 OR d.delegate_id = $2)
          ORDER BY d.starts_on DESC`,
        [scope.workspaceId, scope.userId, scope.privileged],
      );
    });
    res.json({ items });
  });

  r.post('/delegations', async (req, res) => {
    const body = parse(delegationBody, req.body);
    const created = await sql.run(async (tx) => {
      const scope = await member(req, tx);
      if (body.delegateId === scope.userId) throw new ValidationError({ delegateId: 'Choose someone else' });
      if (!(await engine.isMember(tx, scope.workspaceId, body.delegateId))) {
        throw new ValidationError({ delegateId: 'That person is not in this workspace' });
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO core_approval_delegations (id, workspace_id, delegator_id, delegate_id, entity_type, starts_on, ends_on, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, scope.workspaceId, scope.userId, body.delegateId, body.entityType ?? null, body.startsOn, body.endsOn, body.reason ?? null],
      );
      return { id };
    });
    res.status(201).json(created);
  });

  r.delete('/delegations/:id', async (req, res) => {
    await sql.run(async (tx) => {
      const scope = await member(req, tx);
      const rows = await tx.query<{ id: string }>(
        `UPDATE core_approval_delegations SET is_active = false
          WHERE id = $1 AND workspace_id = $2 AND ($4 OR delegator_id = $3) RETURNING id`,
        [idParam(req), scope.workspaceId, scope.userId, scope.privileged],
      );
      if (rows.length === 0) throw new NotFoundError('Delegation', idParam(req));
    });
    res.status(204).end();
  });

  return r;
}
