import { type RequestHandler, type Router } from 'express';
import { z } from 'zod';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import { exportFormat, reportQuery, type AnalyticsService } from '../services/analytics.service.js';
import { ATTACHMENT_ENTITIES, attachmentKind, type AttachmentService } from '../services/attachment.service.js';
import { ruleUpdateBody, settingsBody, type SupplyAutomation } from '../services/automation.service.js';
import { parse, type RouteKit, sendBuffer, sendStream } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;

const ruleKey = z.string().trim().regex(/^[a-z_]{2,60}$/);
const reportKey = z.string().trim().regex(/^[a-z_]{2,60}$/);
const directoryQuery = z.object({ q: z.string().max(120).optional() });
const attachmentListQuery = z.object({ entity: z.enum(ATTACHMENT_ENTITIES), entityId: z.string().uuid() });
const uploadFields = z.object({ entity: z.enum(ATTACHMENT_ENTITIES), entityId: z.string().uuid(), kind: attachmentKind });

export function mountPlatformRoutes(
  r: Router,
  k: RouteKit,
  s: { analytics: AnalyticsService; attachments: AttachmentService; automation: SupplyAutomation; upload: RequestHandler },
): void {
  const { gate, actor, ws, id } = k;
  const { analytics, attachments, automation, upload } = s;

  r.get('/overview', gate(S.dashboard, R), async (req, res) => res.json(await analytics.dashboard(actor(req), ws(req))));
  r.get('/search', gate(S.dashboard, R), async (req, res) => res.json(await analytics.search(actor(req), ws(req), parse(directoryQuery, req.query).q ?? '')));
  r.get('/briefing', gate(S.dashboard, R), async (req, res) => res.json(await analytics.briefing(actor(req), ws(req))));

  r.get('/directory', gate(S.dashboard, R), async (req, res) =>
    res.json(await analytics.directory(actor(req), ws(req), parse(directoryQuery, req.query).q)));

  // ---- reports (each report enforces its own module permission and cost masking)
  r.get('/reports', gate(S.analytics, R), async (req, res) => res.json(await analytics.catalog(actor(req), ws(req))));
  r.get('/reports/:key', gate(S.analytics, R), async (req, res) =>
    res.json(await analytics.run(actor(req), ws(req), parse(reportKey, req.params.key), parse(reportQuery, req.query))));
  r.get('/reports/:key/export', gate(S.analytics, R), async (req, res) => {
    const format = parse(exportFormat, req.query.format ?? 'csv');
    const out = await analytics.export(actor(req), ws(req), parse(reportKey, req.params.key), parse(reportQuery, req.query), format);
    sendBuffer(res, out.body, out.contentType, out.filename, false);
  });

  // ---- attachments (permission resolved from the owning entity)
  r.get('/attachments', async (req, res) => {
    const q = parse(attachmentListQuery, req.query);
    res.json(await attachments.list(actor(req), ws(req), q.entity, q.entityId));
  });
  r.post('/attachments', upload, async (req, res) => {
    const body = parse(uploadFields, req.body);
    res.status(201).json(await attachments.upload(actor(req), ws(req), body.entity, body.entityId, body.kind, req.file));
  });
  r.get('/attachments/:id/download', async (req, res) => sendStream(res, await attachments.download(actor(req), ws(req), id(req))));
  r.delete('/attachments/:id', async (req, res) => {
    await attachments.remove(actor(req), ws(req), id(req));
    res.status(204).end();
  });

  // ---- automation & settings
  r.get('/automation/rules', gate(S.automation, R), async (req, res) => res.json(await automation.rules(actor(req), ws(req))));
  r.patch('/automation/rules/:key', gate(S.automation, AccessLevel.UPDATE), async (req, res) =>
    res.json(await automation.updateRule(actor(req), ws(req), parse(ruleKey, req.params.key), parse(ruleUpdateBody, req.body))));
  r.post('/automation/rules/:key/run', gate(S.automation, AccessLevel.UPDATE), async (req, res) =>
    res.json(await automation.runNow(actor(req), ws(req), parse(ruleKey, req.params.key))));
  r.get('/settings', gate(S.settings, R), async (req, res) => res.json(await automation.settings(actor(req), ws(req))));
  r.patch('/settings', gate(S.settings, AccessLevel.UPDATE), async (req, res) => res.json(await automation.updateSettings(actor(req), ws(req), parse(settingsBody, req.body))));
  r.post('/settings/registration-key', gate(S.settings, AccessLevel.ALL), async (req, res) => res.json(await automation.rotateRegistrationKey(actor(req), ws(req))));
}
