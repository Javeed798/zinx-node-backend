import { Router } from 'express';
import type { DataSource } from 'typeorm';

import { parse } from '../controllers/people/leave-parse.js';
import type { Logger } from '../common/logger.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import {
  abBody,
  cellBody,
  commentBody,
  domainBody,
  heatBody,
  linkBody,
  noteBody,
  notebookBody,
  postBody,
  sheetBody,
  siteBody,
  sitePageBody,
  SuitePlatformService,
  vaultBody,
  voiceSettingsBody,
} from '../services/suite-platform.service.js';
import { routeKit } from '../supply/routes/kit.js';

function owned(prefixes: readonly string[]) {
  return (req: { path: string }, _res: unknown, next: (arg?: unknown) => void) => {
    if (!prefixes.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
      next('router');
      return;
    }
    next();
  };
}

export function createSuitePlatformRouters(deps: {
  orm: DataSource;
  logger: Logger;
  secretKey: string;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { platform: SuitePlatformService; mounts: readonly { path: string; router: Router }[] } {
  const platform = new SuitePlatformService(new OrmUnitOfWork(deps.orm, deps.logger), deps.secretKey);
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/sites', '/heatmaps', '/ab-tests', '/links', '/domains']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/sites', gate('crm.marketing.sites', AccessLevel.READ), async (req, res) => res.json(await platform.listSites(actor(req), ws(req))));
  crm.post('/sites', gate('crm.marketing.sites', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createSite(actor(req), ws(req), parse(siteBody, req.body))));
  crm.post('/sites/:siteId/publish', gate('crm.marketing.sites', AccessLevel.UPDATE), async (req, res) =>
    res.json(await platform.publishSite(actor(req), ws(req), id(req, 'siteId'), true)));
  crm.post('/sites/:siteId/unpublish', gate('crm.marketing.sites', AccessLevel.UPDATE), async (req, res) =>
    res.json(await platform.publishSite(actor(req), ws(req), id(req, 'siteId'), false)));
  crm.post('/sites/:siteId/pages', gate('crm.marketing.sites', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.addSitePage(actor(req), ws(req), id(req, 'siteId'), parse(sitePageBody, req.body))));
  crm.get('/heatmaps', gate('crm.marketing.heatmaps', AccessLevel.READ), async (req, res) => res.json(await platform.heatmap(actor(req), ws(req))));
  crm.get('/ab-tests', gate('crm.marketing.experiments', AccessLevel.READ), async (req, res) => res.json(await platform.listTests(actor(req), ws(req))));
  crm.post('/ab-tests', gate('crm.marketing.experiments', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createTest(actor(req), ws(req), parse(abBody, req.body))));
  crm.post('/ab-tests/:testId/:status', gate('crm.marketing.experiments', AccessLevel.UPDATE), async (req, res) =>
    res.json(await platform.setTestStatus(actor(req), ws(req), id(req, 'testId'), String(req.params.status ?? ''))));
  crm.get('/links', gate('crm.marketing.links', AccessLevel.READ), async (req, res) => res.json(await platform.listLinks(actor(req), ws(req))));
  crm.post('/links', gate('crm.marketing.links', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createLink(actor(req), ws(req), parse(linkBody, req.body))));
  crm.get('/domains', gate('crm.marketing.domains', AccessLevel.READ), async (req, res) => res.json(await platform.listDomains(actor(req), ws(req))));
  crm.post('/domains', gate('crm.marketing.domains', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createDomain(actor(req), ws(req), parse(domainBody, req.body))));
  crm.post('/domains/:domainId/verify', gate('crm.marketing.domains', AccessLevel.UPDATE), async (req, res) =>
    res.json(await platform.verifyDomain(actor(req), ws(req), id(req, 'domainId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/intranet', '/notebooks', '/sheets']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/intranet', gate('work.intranet', AccessLevel.READ), async (req, res) => res.json(await platform.listIntranet(actor(req), ws(req))));
  work.post('/intranet', gate('work.intranet', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createPost(actor(req), ws(req), parse(postBody, req.body))));
  work.post('/intranet/:postId/comments', gate('work.intranet', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.addComment(actor(req), ws(req), id(req, 'postId'), parse(commentBody, req.body))));
  work.get('/notebooks', gate('work.notebook', AccessLevel.READ), async (req, res) => res.json(await platform.listNotebooks(actor(req), ws(req))));
  work.post('/notebooks', gate('work.notebook', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createNotebook(actor(req), ws(req), parse(notebookBody, req.body))));
  work.post('/notebooks/:notebookId/notes', gate('work.notebook', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.addNote(actor(req), ws(req), id(req, 'notebookId'), parse(noteBody, req.body))));
  work.get('/sheets', gate('work.sheets', AccessLevel.READ), async (req, res) => res.json(await platform.listSheets(actor(req), ws(req))));
  work.post('/sheets', gate('work.sheets', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createSheet(actor(req), ws(req), parse(sheetBody, req.body))));
  work.get('/sheets/:sheetId', gate('work.sheets', AccessLevel.READ), async (req, res) =>
    res.json(await platform.sheetDetail(actor(req), ws(req), id(req, 'sheetId'))));
  work.put('/sheets/:sheetId/cells', gate('work.sheets', AccessLevel.UPDATE), async (req, res) =>
    res.json(await platform.saveCell(actor(req), ws(req), id(req, 'sheetId'), parse(cellBody, req.body))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/voice-settings']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/voice-settings', gate('service.voice', AccessLevel.READ), async (req, res) =>
    res.json(await platform.voiceSettings(actor(req), ws(req))));
  service.put('/voice-settings', gate('service.voice', AccessLevel.UPDATE), async (req, res) =>
    res.json(await platform.saveVoiceSettings(actor(req), ws(req), parse(voiceSettingsBody, req.body))));

  const vault = Router({ mergeParams: true });
  vault.use(deps.requireAuth.handler);
  vault.get('/', gate('settings.vault', AccessLevel.READ), async (req, res) => res.json(await platform.listVault(actor(req), ws(req))));
  vault.post('/', gate('settings.vault', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await platform.createVault(actor(req), ws(req), parse(vaultBody, req.body))));
  vault.post('/:itemId/reveal', gate('settings.vault', AccessLevel.READ), async (req, res) =>
    res.json(await platform.revealVault(actor(req), ws(req), id(req, 'itemId'))));

  const pub = Router();
  pub.get('/sites/:workspaceId/:slug', async (req, res) =>
    res.json(await platform.publicSite(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), typeof req.query.page === 'string' ? req.query.page : 'home')));
  pub.get('/sites/:workspaceId/:slug/:page', async (req, res) =>
    res.json(await platform.publicSite(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), String(req.params.page ?? 'home'))));
  pub.post('/pages/:workspaceId/:slug/heat', async (req, res) =>
    res.status(201).json(await platform.recordHeat(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), parse(heatBody, req.body))));
  pub.post('/pages/:workspaceId/:slug/variant', async (req, res) =>
    res.json(
      (await platform.publicVariant(
        String(req.params.workspaceId ?? ''),
        String(req.params.slug ?? ''),
        typeof req.body?.visitorKey === 'string' ? req.body.visitorKey : 'anon',
      )) ?? { variant: null },
    ));
  pub.get('/links/:code', async (req, res) => res.json(await platform.resolveLink(String(req.params.code ?? ''))));
  pub.post('/assist/:code/share', async (req, res) =>
    res.json(await platform.markAssistSharing(String(req.params.code ?? ''), req.body?.sharing !== false)));

  return {
    platform,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/vault', router: vault },
      { path: '/api/v1/public/suite', router: pub },
    ],
  };
}
