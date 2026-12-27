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
  bugBody,
  bugStatusBody,
  cardBody,
  guideBody,
  guideStepBody,
  inboxBody,
  officeItemBody,
  sharedMessageBody,
  SuiteOfficeService,
  todoItemBody,
  todoListBody,
  visitorBody,
  wikiPageBody,
  wikiSpaceBody,
  writerBody,
  writerPatch,
} from '../services/suite-office.service.js';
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

export function createSuiteOfficeRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { office: SuiteOfficeService; mounts: readonly { path: string; router: Router }[] } {
  const office = new SuiteOfficeService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const work = Router({ mergeParams: true });
  work.use(owned(['/office', '/writer', '/wiki', '/inbox', '/todos', '/guides', '/bugs']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/office', gate('work.office', AccessLevel.READ), async (req, res) => res.json(await office.listOffice(actor(req), ws(req))));
  work.post('/office', gate('work.office', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createOffice(actor(req), ws(req), parse(officeItemBody, req.body))));
  work.post('/office/:itemId/publish', gate('work.office', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.publishOffice(actor(req), ws(req), id(req, 'itemId'), true)));
  work.get('/writer', gate('work.writer', AccessLevel.READ), async (req, res) => res.json(await office.listWriter(actor(req), ws(req))));
  work.post('/writer', gate('work.writer', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createWriter(actor(req), ws(req), parse(writerBody, req.body))));
  work.post('/writer/:docId', gate('work.writer', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.updateWriter(actor(req), ws(req), id(req, 'docId'), parse(writerPatch, req.body))));
  work.post('/writer/:docId/publish', gate('work.writer', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.publishWriter(actor(req), ws(req), id(req, 'docId'), true)));
  work.get('/wiki', gate('work.wiki', AccessLevel.READ), async (req, res) => res.json(await office.listWiki(actor(req), ws(req))));
  work.post('/wiki', gate('work.wiki', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createWikiSpace(actor(req), ws(req), parse(wikiSpaceBody, req.body))));
  work.post('/wiki/:spaceId/pages', gate('work.wiki', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createWikiPage(actor(req), ws(req), id(req, 'spaceId'), parse(wikiPageBody, req.body))));
  work.post('/wiki/pages/:pageId/publish', gate('work.wiki', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.publishWikiPage(actor(req), ws(req), id(req, 'pageId'), true)));
  work.get('/inbox', gate('work.inbox', AccessLevel.READ), async (req, res) => res.json(await office.listInboxes(actor(req), ws(req))));
  work.post('/inbox', gate('work.inbox', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createInbox(actor(req), ws(req), parse(inboxBody, req.body))));
  work.post('/inbox/:inboxId/messages', gate('work.inbox', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.addInboxMessage(actor(req), ws(req), id(req, 'inboxId'), parse(sharedMessageBody, req.body))));
  work.post('/inbox/messages/:messageId/:status', gate('work.inbox', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.setInboxMessageStatus(actor(req), ws(req), id(req, 'messageId'), String(req.params.status ?? ''))));
  work.get('/todos', gate('work.todos', AccessLevel.READ), async (req, res) => res.json(await office.listTodos(actor(req), ws(req))));
  work.post('/todos', gate('work.todos', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createTodoList(actor(req), ws(req), parse(todoListBody, req.body))));
  work.post('/todos/:listId/items', gate('work.todos', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.addTodoItem(actor(req), ws(req), id(req, 'listId'), parse(todoItemBody, req.body))));
  work.post('/todos/items/:itemId/done', gate('work.todos', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.toggleTodoItem(actor(req), ws(req), id(req, 'itemId'), true)));
  work.get('/guides', gate('work.guides', AccessLevel.READ), async (req, res) => res.json(await office.listGuides(actor(req), ws(req))));
  work.post('/guides', gate('work.guides', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createGuide(actor(req), ws(req), parse(guideBody, req.body))));
  work.post('/guides/:guideId/steps', gate('work.guides', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.addGuideStep(actor(req), ws(req), id(req, 'guideId'), parse(guideStepBody, req.body))));
  work.post('/guides/:guideId/publish', gate('work.guides', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.publishGuide(actor(req), ws(req), id(req, 'guideId'), true)));
  work.get('/bugs', gate('work.bugs', AccessLevel.READ), async (req, res) => res.json(await office.listBugs(actor(req), ws(req))));
  work.post('/bugs', gate('work.bugs', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createBug(actor(req), ws(req), parse(bugBody, req.body))));
  work.post('/bugs/:bugId/status', gate('work.bugs', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.setBugStatus(actor(req), ws(req), id(req, 'bugId'), parse(bugStatusBody, req.body).status)));

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/cards']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/cards', gate('crm.marketing.cards', AccessLevel.READ), async (req, res) => res.json(await office.listCards(actor(req), ws(req))));
  crm.post('/cards', gate('crm.marketing.cards', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.createCard(actor(req), ws(req), parse(cardBody, req.body))));
  crm.post('/cards/:cardId/publish', gate('crm.marketing.cards', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.publishCard(actor(req), ws(req), id(req, 'cardId'), true)));

  const people = Router({ mergeParams: true });
  people.use(owned(['/visitors']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/visitors', gate('people.visitors', AccessLevel.READ), async (req, res) => res.json(await office.listVisitors(actor(req), ws(req))));
  people.post('/visitors', gate('people.visitors', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await office.checkInVisitor(actor(req), ws(req), parse(visitorBody, req.body))));
  people.post('/visitors/:visitorId/checkout', gate('people.visitors', AccessLevel.UPDATE), async (req, res) =>
    res.json(await office.checkOutVisitor(actor(req), ws(req), id(req, 'visitorId'))));

  const pub = Router();
  pub.get('/office/:workspaceId/:slug', async (req, res) =>
    res.json(await office.publicOffice(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/write/:workspaceId/:slug', async (req, res) =>
    res.json(await office.publicWriter(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/wiki/:workspaceId/:spaceSlug/:pageSlug', async (req, res) =>
    res.json(await office.publicWiki(String(req.params.workspaceId ?? ''), String(req.params.spaceSlug ?? ''), String(req.params.pageSlug ?? ''))));
  pub.get('/cards/:workspaceId/:slug', async (req, res) =>
    res.json(await office.publicCard(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));

  return {
    office,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/public/suite', router: pub },
    ],
  };
}
