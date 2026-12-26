import { type Request, type RequestHandler, Router } from 'express';
import { z } from 'zod';

import { idParam } from '../../controllers/people/leave-parse.js';
import { AuthSessionResponseDto } from '../../dtos/user-response.dto.js';
import { actorOf } from '../../http/actor.js';
import { shipmentBody, shipmentEventBody, shipmentQuery } from '../services/logistics.service.js';
import { vendorPoActionBody } from '../services/po.service.js';
import {
  acceptInviteBody,
  portalDeclineBody,
  portalInviteBody,
  portalInvoiceBody,
  portalProfileBody,
  portalQuoteBody,
  registrationBody,
  type VendorPortalService,
} from '../services/portal.service.js';
import { carResponseBody, dashboardQuery } from '../services/supplier-quality.service.js';
import { vendorDocumentBody } from '../services/vendor.service.js';
import { clientMeta, pageQuery, parse, reasonBody, sendBuffer, sendStream } from './kit.js';

const keyParam = z.string().trim().min(16).max(128);
const tokenQuery = z.object({ token: z.string().trim().min(16).max(256) });
const rfqQuery = pageQuery.extend({ open: z.enum(['true', 'false']).optional() });

export type PortalPublicLimits = {
  /** Key/token lookups — blunts enumeration of registration keys and invite tokens. */
  lookup?: RequestHandler;
  /** Self-registration submissions (creates vendor records and sends mail). */
  register?: RequestHandler;
  /** Invite acceptance (creates a core user and issues a session). */
  accept?: RequestHandler;
};

const pass: RequestHandler = (_req, _res, next) => next();

/** Unauthenticated supplier self-registration & invitation acceptance. */
export function createPortalPublicRouter(portal: VendorPortalService, limits: PortalPublicLimits = {}): Router {
  const r = Router();
  const lookup = limits.lookup ?? pass;
  r.get('/register/:key', lookup, async (req, res) => res.json(await portal.registrationInfo(parse(keyParam, req.params.key))));
  r.post('/register/:key', lookup, limits.register ?? pass, async (req, res) =>
    res.status(201).json(await portal.register(parse(keyParam, req.params.key), parse(registrationBody, req.body))));
  r.get('/invites', lookup, async (req, res) => res.json(await portal.invitePreview(parse(tokenQuery, req.query).token)));
  r.post('/invites/accept', lookup, limits.accept ?? pass, async (req, res) => {
    const meta = clientMeta(req);
    const result = await portal.acceptInvite(parse(acceptInviteBody, req.body), { ip: meta.ip ?? undefined, userAgent: meta.userAgent ?? undefined });
    res.json(
      new AuthSessionResponseDto({
        ...result.tokens,
        user: result.user,
        organization: result.organization,
        workspace: result.workspace,
        onboarding: result.onboarding,
        roleIds: result.roleIds,
        isSuper: result.isSuper,
        isOrgAdmin: result.isOrgAdmin,
        canInvite: result.canInvite,
      }),
    );
  });
  return r;
}

/** Authenticated supplier portal. Every call re-resolves the caller's membership of the vendor in the URL. */
export function createPortalRouter(portal: VendorPortalService, deps: { requireAuth: RequestHandler; upload: RequestHandler; idempotent?: RequestHandler }): Router {
  const r = Router();
  r.use(deps.requireAuth);
  if (deps.idempotent) r.use(deps.idempotent);
  const vid = (req: Request) => idParam(req, 'vendorId');

  r.get('/accounts', async (req, res) => res.json(await portal.accounts(actorOf(req))));
  r.get('/:vendorId/dashboard', async (req, res) => res.json(await portal.dashboard(actorOf(req), vid(req))));

  r.get('/:vendorId/profile', async (req, res) => res.json(await portal.profile(actorOf(req), vid(req))));
  r.patch('/:vendorId/profile', async (req, res) => res.json(await portal.updateProfile(actorOf(req), vid(req), parse(portalProfileBody, req.body))));
  r.post('/:vendorId/documents', deps.upload, async (req, res) =>
    res.status(201).json(await portal.addDocument(actorOf(req), vid(req), parse(vendorDocumentBody, req.body), req.file)));
  r.post('/:vendorId/onboarding/submit', async (req, res) => res.json(await portal.submitOnboarding(actorOf(req), vid(req))));
  r.get('/:vendorId/files/:id', async (req, res) => sendStream(res, await portal.downloadAttachment(actorOf(req), vid(req), idParam(req, 'id'))));

  r.post('/:vendorId/team', async (req, res) => res.status(201).json(await portal.inviteColleague(actorOf(req), vid(req), parse(portalInviteBody, req.body))));
  r.delete('/:vendorId/team/:id', async (req, res) => res.json(await portal.disableColleague(actorOf(req), vid(req), idParam(req, 'id'))));

  r.get('/:vendorId/rfqs', async (req, res) => {
    const q = parse(rfqQuery, req.query);
    res.json(await portal.rfqs(actorOf(req), vid(req), { page: q.page, pageSize: q.pageSize, open: q.open === undefined ? undefined : q.open === 'true' }));
  });
  r.get('/:vendorId/rfqs/:id', async (req, res) => res.json(await portal.rfq(actorOf(req), vid(req), idParam(req, 'id'))));
  r.post('/:vendorId/rfqs/:id/quote', async (req, res) => res.status(201).json(await portal.submitQuote(actorOf(req), vid(req), idParam(req, 'id'), parse(portalQuoteBody, req.body))));
  r.post('/:vendorId/rfqs/:id/decline', async (req, res) =>
    res.json(await portal.declineRfq(actorOf(req), vid(req), idParam(req, 'id'), parse(portalDeclineBody, req.body).reason)));

  r.get('/:vendorId/orders', async (req, res) => res.json(await portal.orders(actorOf(req), vid(req), parse(pageQuery, req.query))));
  r.get('/:vendorId/orders/:id', async (req, res) => res.json(await portal.order(actorOf(req), vid(req), idParam(req, 'id'))));
  r.get('/:vendorId/orders/:id/pdf', async (req, res) =>
    sendBuffer(res, await portal.orderPdf(actorOf(req), vid(req), idParam(req, 'id')), 'application/pdf', 'purchase-order.pdf'));
  r.post('/:vendorId/orders/:id/action', async (req, res) => res.json(await portal.orderAction(actorOf(req), vid(req), idParam(req, 'id'), parse(vendorPoActionBody, req.body))));

  r.get('/:vendorId/shipments', async (req, res) => res.json(await portal.shipments(actorOf(req), vid(req), parse(shipmentQuery, req.query))));
  r.get('/:vendorId/orders/:id/shippable', async (req, res) => res.json(await portal.shippable(actorOf(req), vid(req), idParam(req, 'id'))));
  r.post('/:vendorId/shipments', async (req, res) => res.status(201).json(await portal.createShipment(actorOf(req), vid(req), parse(shipmentBody, req.body))));
  r.get('/:vendorId/shipments/:id', async (req, res) => res.json(await portal.shipment(actorOf(req), vid(req), idParam(req, 'id'))));
  r.post('/:vendorId/shipments/:id/events', async (req, res) =>
    res.json(await portal.shipmentEvent(actorOf(req), vid(req), idParam(req, 'id'), parse(shipmentEventBody, req.body))));
  r.post('/:vendorId/shipments/:id/cancel', async (req, res) =>
    res.json(await portal.cancelShipment(actorOf(req), vid(req), idParam(req, 'id'), parse(reasonBody, req.body).reason)));

  r.get('/:vendorId/returns', async (req, res) => res.json(await portal.returns(actorOf(req), vid(req))));
  r.get('/:vendorId/returns/:id', async (req, res) => res.json(await portal.returnNote(actorOf(req), vid(req), idParam(req, 'id'))));

  r.get('/:vendorId/scorecard', async (req, res) => res.json(await portal.scorecard(actorOf(req), vid(req), parse(dashboardQuery, req.query).days)));
  r.get('/:vendorId/corrective-actions', async (req, res) => res.json(await portal.correctiveActions(actorOf(req), vid(req))));
  r.get('/:vendorId/corrective-actions/:id', async (req, res) => res.json(await portal.correctiveAction(actorOf(req), vid(req), idParam(req, 'id'))));
  r.post('/:vendorId/corrective-actions/:id/respond', async (req, res) =>
    res.json(await portal.respondCorrectiveAction(actorOf(req), vid(req), idParam(req, 'id'), parse(carResponseBody, req.body))));

  r.get('/:vendorId/invoices', async (req, res) => res.json(await portal.invoices(actorOf(req), vid(req), parse(pageQuery, req.query))));
  r.get('/:vendorId/invoices/:id', async (req, res) => res.json(await portal.invoice(actorOf(req), vid(req), idParam(req, 'id'))));
  r.post('/:vendorId/invoices', deps.upload, async (req, res) =>
    res.status(201).json(await portal.submitInvoice(actorOf(req), vid(req), parse(portalInvoiceBody, multipartJson(req.body)), req.file)));
  r.get('/:vendorId/payments', async (req, res) => res.json(await portal.payments(actorOf(req), vid(req))));
  return r;
}

/** Multipart forms carry the structured invoice as a JSON `payload` field next to the file. */
function multipartJson(body: unknown): unknown {
  if (body && typeof body === 'object' && typeof (body as { payload?: unknown }).payload === 'string') {
    try {
      return JSON.parse((body as { payload: string }).payload);
    } catch {
      return {};
    }
  }
  return body;
}
