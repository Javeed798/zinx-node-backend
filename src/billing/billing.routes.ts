import { Router } from 'express';
import express from 'express';
import { z } from 'zod';

import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { zodDetails } from '../http/zod-details.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePlatformOwnerMiddleware } from '../middleware/require-platform-owner.middleware.js';
import type { BillingService } from './billing.service.js';
import { PLAN_IDS, type PlanId } from './catalog.js';
import type { EntitlementService } from './entitlement.service.js';

const checkoutBody = z
  .object({
    planId: z.enum(PLAN_IDS),
    method: z.enum(['hosted', 'upi', 'nb', 'card']).optional(),
    phone: z.string().trim().min(8).max(16).optional(),
  })
  .strict();

const grantBody = z
  .object({
    planId: z.enum(PLAN_IDS),
    days: z.coerce.number().int().min(1).max(366),
  })
  .strict();

const extendBody = z.object({ days: z.coerce.number().int().min(1).max(90) }).strict();

export function createBillingRouters(input: {
  billing: BillingService;
  entitlements: EntitlementService;
  requireAuth: RequireAuthMiddleware;
  requirePlatformOwner: RequirePlatformOwnerMiddleware;
  frontendUrl: string;
}): { staff: Router; public: Router } {
  const staff = Router();
  staff.use(input.requireAuth.handler);
  staff.get('/catalog', (_req, res) => {
    res.json(input.billing.catalog());
  });
  staff.get('/subscription', async (req, res) => {
    res.json(await input.billing.subscription(actorOf(req)));
  });
  staff.get('/invoices', async (req, res) => {
    const page = req.query.page === undefined ? undefined : readPage(req.query);
    res.json(await input.billing.invoices(actorOf(req), page));
  });
  staff.get('/payments/:txnid', async (req, res) => {
    res.json(await input.billing.payment(actorOf(req), String(req.params.txnid ?? '')));
  });
  staff.post('/checkout', async (req, res) => {
    const parsed = checkoutBody.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    res.status(201).json(await input.billing.checkout(actorOf(req), parsed.data));
  });
  staff.post('/stub/pay', async (req, res) => {
    const txnid = typeof req.body?.txnid === 'string' ? req.body.txnid : '';
    if (!txnid) throw new ValidationError({ txnid: 'Required' });
    res.json(await input.billing.completeStub(actorOf(req), txnid));
  });

  staff.get('/admin/organizations', input.requirePlatformOwner.handler, async (_req, res) => {
    res.json({ items: await input.entitlements.listOrganizations() });
  });
  staff.post('/admin/organizations/:organizationId/complimentary', input.requirePlatformOwner.handler, async (req, res) => {
    const parsed = grantBody.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    await input.entitlements.grantComplimentary(
      String(req.params.organizationId),
      parsed.data.planId as PlanId,
      parsed.data.days,
      actorOf(req).userId,
    );
    res.json(await input.entitlements.snapshot(String(req.params.organizationId), actorOf(req)));
  });
  staff.post('/admin/organizations/:organizationId/extend-trial', input.requirePlatformOwner.handler, async (req, res) => {
    const parsed = extendBody.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    await input.entitlements.extendTrial(String(req.params.organizationId), parsed.data.days, actorOf(req).userId);
    res.json(await input.entitlements.snapshot(String(req.params.organizationId), actorOf(req)));
  });

  const pub = Router();
  const form = express.urlencoded({ extended: false, limit: '1mb' });
  const finish = async (req: { body: unknown }, res: { redirect: (url: string) => void; json: (body: unknown) => void }, asRedirect: boolean) => {
    const result = await input.billing.handleCallback(req.body);
    if (asRedirect) {
      const status = result.status === 'paid' ? 'success' : result.status === 'pending' ? 'pending' : 'failure';
      res.redirect(`${input.frontendUrl}/billing/return?txnid=${encodeURIComponent(result.txnid)}&status=${status}`);
      return;
    }
    res.json(result);
  };
  pub.post('/payu/callback', form, async (req, res) => {
    await finish(req, res, true);
  });
  pub.post('/payu/webhook', form, async (req, res) => {
    await finish(req, res, false);
  });

  return { staff, public: pub };
}
