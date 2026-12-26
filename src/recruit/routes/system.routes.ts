import { Router } from 'express';

import { workspaceParam } from '../../controllers/people/leave-parse.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { RecruitSystemService } from '../system.service.js';

export function createSystemRouter(deps: { permit: RequirePermissionFactory; system: RecruitSystemService }): Router {
  const r = Router({ mergeParams: true });
  const { system } = deps;
  const base = '/recruit/system';

  r.get(`${base}/health`, deps.permit.require(RECRUIT_SLUGS.settings, AccessLevel.READ).handler, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await system.health(actorOf(req), workspaceParam(req)));
  });
  r.post(`${base}/jobs/:name/run`, deps.permit.require(RECRUIT_SLUGS.settings, AccessLevel.UPDATE).handler, async (req, res) => {
    const name = String(req.params.name ?? '');
    if (!/^recruit\.[a-z0-9.-]{1,60}$/.test(name)) throw new NotFoundError('Job', name);
    res.json(await system.runJob(actorOf(req), workspaceParam(req), name));
  });

  return r;
}
