import { expect } from 'vitest';

import type { Harness, TestUser } from './harness.js';

export type DefaultOptions = Record<
  'planned' | 'active' | 'completed' | 'medium' | 'high' | 'onTrack' | 'atRisk' | 'usd' | 'task' | 'bug',
  string
>;

export type WorkFixtures = {
  opt: DefaultOptions;
  ws: (workspaceId?: string) => string;
  createProject: (user?: TestUser, extra?: Record<string, unknown>) => Promise<{ id: string; code: string; name: string }>;
  createTask: (projectId: string, extra?: Record<string, unknown>, user?: TestUser) => Promise<{ id: string; name: string }>;
  /** Adds `user` to the project directly, bypassing the invitation flow. */
  addProjectMember: (projectId: string, user: TestUser, role?: 'member' | 'viewer') => Promise<void>;
  /** Gives `user` a direct permission grant on a nav node. */
  grant: (user: TestUser, navSlug: string, level: number) => Promise<void>;
};

export async function workFixtures(h: Harness): Promise<WorkFixtures> {
  let counter = 0;
  const opt: DefaultOptions = {
    planned: await h.option('status', 'planned'),
    active: await h.option('status', 'active'),
    completed: await h.option('status', 'completed'),
    medium: await h.option('priority', 'medium'),
    high: await h.option('priority', 'high'),
    onTrack: await h.option('health', 'on_track'),
    atRisk: await h.option('health', 'at_risk'),
    usd: await h.option('currency', 'USD'),
    task: await h.option('task_type', 'task'),
    bug: await h.option('task_type', 'bug'),
  };
  const ws = (workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}`;

  return {
    opt,
    ws,
    createProject: async (user = h.admin, extra = {}) => {
      const res = await h.as(user).post(`${ws()}/projects`, {
        name: `E2E Project ${Date.now().toString(36)}${++counter}`,
        statusId: opt.active,
        priorityId: opt.medium,
        healthId: opt.onTrack,
        currencyId: opt.usd,
        ...extra,
      });
      expect(res.status).toBe(201);
      return res.body;
    },
    createTask: async (projectId, extra = {}, user = h.admin) => {
      const res = await h.as(user).post(`${ws()}/projects/${projectId}/tasks`, {
        name: `E2E Task ${++counter}`,
        taskTypeId: opt.task,
        statusId: opt.planned,
        priorityId: opt.medium,
        ...extra,
      });
      expect(res.status).toBe(201);
      return res.body;
    },
    addProjectMember: async (projectId, user, role = 'member') => {
      await h.db.query(
        `INSERT INTO prj_members (project_id, user_id, role) VALUES ($1, $2, $3)`,
        [projectId, user.id, role],
      );
    },
    grant: async (user, navSlug, level) => {
      const node = await h.db.query<{ id: string }>(`SELECT id FROM core_nav_nodes WHERE slug = $1`, [navSlug]);
      const res = await h.as(h.admin).post(`/api/v1/rbac/users/${user.id}/grants`, { navNodeId: node.rows[0]!.id, level });
      expect(res.status).toBe(201);
    },
  };
}
