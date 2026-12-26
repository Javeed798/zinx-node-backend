import { type Router } from 'express';
import { z } from 'zod';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import { poBody, poListQuery, poPatch, type PurchaseOrderService } from '../services/po.service.js';
import {
  awardBody,
  type ProcurementService,
  quotationBody,
  requisitionBody,
  requisitionListQuery,
  requisitionPatch,
  rfqBody,
} from '../services/procurement.service.js';
import { grnBody, inspectionBody, type ReceivingService, returnBody, returnCloseBody, returnDispatchBody } from '../services/receiving.service.js';
import {
  vendorBody,
  vendorDocumentBody,
  vendorListQuery,
  vendorPatch,
  type VendorService,
  vendorStatusBody,
  vendorUserBody,
} from '../services/vendor.service.js';
import { optionalReasonBody, pageQuery, parse, reasonBody, type RouteKit, sendBuffer } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

const sendPoBody = z.object({ to: z.string().trim().email().max(320).nullable().optional(), message: z.string().trim().max(4000).nullable().optional() });
const serialsBody = z.object({
  serialsByLine: z
    .record(z.string().uuid(), z.object({ good: z.array(z.string().trim().min(1).max(120)).max(5000).default([]), damaged: z.array(z.string().trim().min(1).max(120)).max(5000).default([]) }))
    .default({}),
});
const grnListQuery = pageQuery.extend({ poId: z.string().uuid().optional() });
const returnListQuery = pageQuery.extend({ vendorId: z.string().uuid().optional() });
const verifyBody = z.object({ verdict: z.enum(['verified', 'rejected']), note: z.string().trim().max(1000).nullable().optional() });
const revisionParam = z.coerce.number().int().min(1);

export function mountProcurementRoutes(
  r: Router,
  k: RouteKit,
  s: { procurement: ProcurementService; pos: PurchaseOrderService; receiving: ReceivingService; vendors: VendorService },
): void {
  const { gate, actor, ws, id } = k;
  const { procurement, pos, receiving, vendors } = s;
  const reason = (body: unknown) => parse(reasonBody, body).reason;
  const optionalReason = (body: unknown) => parse(optionalReasonBody, body ?? {}).reason ?? null;

  // ---- requisitions (service enforces own-vs-all visibility)
  r.get('/requisitions', async (req, res) => res.json(await procurement.listRequisitions(actor(req), ws(req), parse(requisitionListQuery, req.query))));
  r.post('/requisitions', async (req, res) => res.status(201).json(await procurement.createRequisition(actor(req), ws(req), parse(requisitionBody, req.body))));
  r.get('/requisitions/:id', async (req, res) => res.json(await procurement.getRequisition(actor(req), ws(req), id(req))));
  r.patch('/requisitions/:id', async (req, res) => res.json(await procurement.updateRequisition(actor(req), ws(req), id(req), parse(requisitionPatch, req.body))));
  r.post('/requisitions/:id/submit', async (req, res) => res.json(await procurement.submit(actor(req), ws(req), id(req))));
  r.post('/requisitions/:id/cancel', async (req, res) => res.json(await procurement.cancel(actor(req), ws(req), id(req), reason(req.body))));
  r.post('/requisitions/:id/close', gate(S.requisitions, U), async (req, res) => res.json(await procurement.close(actor(req), ws(req), id(req), optionalReason(req.body))));

  // ---- RFQs & quotations
  r.get('/rfqs', gate(S.rfqs, R), async (req, res) => res.json(await procurement.listRfqs(actor(req), ws(req), parse(pageQuery, req.query))));
  r.post('/rfqs', gate(S.rfqs, W), async (req, res) => res.status(201).json(await procurement.createRfq(actor(req), ws(req), parse(rfqBody, req.body))));
  r.get('/rfqs/:id', gate(S.rfqs, R), async (req, res) => res.json(await procurement.getRfq(actor(req), ws(req), id(req))));
  r.post('/rfqs/:id/send', gate(S.rfqs, W), async (req, res) => res.json(await procurement.sendRfq(actor(req), ws(req), id(req))));
  r.post('/rfqs/:id/quotations', gate(S.rfqs, W), async (req, res) =>
    res.status(201).json(await procurement.recordQuotation(actor(req), ws(req), id(req), parse(quotationBody, req.body))));
  r.get('/rfqs/:id/compare', gate(S.rfqs, R), async (req, res) => res.json(await procurement.compare(actor(req), ws(req), id(req))));
  r.post('/rfqs/:id/evaluate', gate(S.rfqs, W), async (req, res) => res.json(await procurement.evaluate(actor(req), ws(req), id(req))));
  r.post('/rfqs/:id/award', gate(S.rfqs, U), async (req, res) => res.json(await procurement.award(actor(req), ws(req), id(req), parse(awardBody, req.body))));
  r.post('/rfqs/:id/close', gate(S.rfqs, W), async (req, res) => res.json(await procurement.closeRfq(actor(req), ws(req), id(req))));
  r.post('/rfqs/:id/cancel', gate(S.rfqs, W), async (req, res) => res.json(await procurement.cancelRfq(actor(req), ws(req), id(req))));

  // ---- purchase orders
  r.get('/purchase-orders', gate(S.purchaseOrders, R), async (req, res) => res.json(await pos.list(actor(req), ws(req), parse(poListQuery, req.query))));
  r.post('/purchase-orders', gate(S.purchaseOrders, W), async (req, res) => res.status(201).json(await pos.create(actor(req), ws(req), parse(poBody, req.body))));
  r.get('/purchase-orders/:id', gate(S.purchaseOrders, R), async (req, res) => res.json(await pos.get(actor(req), ws(req), id(req))));
  r.get('/purchase-orders/:id/revisions/:revision', gate(S.purchaseOrders, R), async (req, res) =>
    res.json(await pos.revision(actor(req), ws(req), id(req), parse(revisionParam, req.params.revision))));
  r.patch('/purchase-orders/:id', gate(S.purchaseOrders, W), async (req, res) => res.json(await pos.update(actor(req), ws(req), id(req), parse(poPatch, req.body))));
  r.post('/purchase-orders/:id/submit', gate(S.purchaseOrders, W), async (req, res) => res.json(await pos.submit(actor(req), ws(req), id(req))));
  r.post('/purchase-orders/:id/send', gate(S.purchaseOrders, W), async (req, res) => res.json(await pos.send(actor(req), ws(req), id(req), parse(sendPoBody, req.body ?? {}))));
  r.get('/purchase-orders/:id/pdf', gate(S.purchaseOrders, R), async (req, res) => {
    const out = await pos.pdf(actor(req), ws(req), id(req));
    sendBuffer(res, out.body, 'application/pdf', out.fileName);
  });
  r.post('/purchase-orders/:id/cancel', gate(S.purchaseOrders, U), async (req, res) => res.json(await pos.cancel(actor(req), ws(req), id(req), reason(req.body))));
  r.post('/purchase-orders/:id/close', gate(S.purchaseOrders, U), async (req, res) => res.json(await pos.close(actor(req), ws(req), id(req), optionalReason(req.body))));
  r.get('/purchase-orders/:id/receivable', gate(S.receiving, R), async (req, res) => res.json(await receiving.receivable(actor(req), ws(req), id(req))));

  // ---- goods receipts & inspection
  r.get('/receipts', gate(S.receiving, R), async (req, res) => res.json(await receiving.list(actor(req), ws(req), parse(grnListQuery, req.query))));
  r.post('/receipts', gate(S.receiving, W), async (req, res) => res.status(201).json(await receiving.create(actor(req), ws(req), parse(grnBody, req.body))));
  r.get('/receipts/:id', gate(S.receiving, R), async (req, res) => res.json(await receiving.get(actor(req), ws(req), id(req))));
  r.post('/receipts/:id/post', gate(S.receiving, W), async (req, res) =>
    res.json(await receiving.post(actor(req), ws(req), id(req), parse(serialsBody, req.body ?? {}).serialsByLine)));
  r.post('/receipts/:id/cancel', gate(S.receiving, W), async (req, res) => res.json(await receiving.cancel(actor(req), ws(req), id(req), reason(req.body))));
  r.get('/receipts/:id/pdf', gate(S.receiving, R), async (req, res) => {
    const out = await receiving.grnPdf(actor(req), ws(req), id(req));
    sendBuffer(res, out.body, 'application/pdf', out.fileName);
  });
  r.get('/inspections', gate(S.receiving, R), async (req, res) =>
    res.json(await receiving.listInspections(actor(req), ws(req), parse(pageQuery, req.query).status)));
  r.post('/inspections/:id', gate(S.receiving, W), async (req, res) => res.json(await receiving.inspect(actor(req), ws(req), id(req), parse(inspectionBody, req.body))));

  // ---- purchase returns
  r.get('/returns', gate(S.returns, R), async (req, res) => res.json(await receiving.listReturns(actor(req), ws(req), parse(returnListQuery, req.query))));
  r.post('/returns', gate(S.returns, W), async (req, res) => res.status(201).json(await receiving.createReturn(actor(req), ws(req), parse(returnBody, req.body))));
  r.get('/returns/candidates', gate(S.returns, R), async (req, res) => res.json(await receiving.returnCandidates(actor(req), ws(req))));
  r.get('/returns/:id', gate(S.returns, R), async (req, res) => res.json(await receiving.getReturn(actor(req), ws(req), id(req))));
  r.post('/returns/:id/submit', gate(S.returns, W), async (req, res) => res.json(await receiving.submitReturn(actor(req), ws(req), id(req))));
  r.post('/returns/:id/dispatch', gate(S.returns, W), async (req, res) =>
    res.json(await receiving.dispatchReturn(actor(req), ws(req), id(req), parse(returnDispatchBody, req.body ?? {}))));
  r.post('/returns/:id/close', gate(S.returns, W), async (req, res) => res.json(await receiving.closeReturn(actor(req), ws(req), id(req), parse(returnCloseBody, req.body ?? {}))));
  r.post('/returns/:id/cancel', gate(S.returns, W), async (req, res) => res.json(await receiving.cancelReturn(actor(req), ws(req), id(req), reason(req.body))));
  r.get('/returns/:id/pdf', gate(S.returns, R), async (req, res) => {
    const out = await receiving.returnPdf(actor(req), ws(req), id(req));
    sendBuffer(res, out.body, 'application/pdf', out.fileName);
  });

  // ---- vendors
  r.get('/vendors', gate(S.vendors, R), async (req, res) => res.json(await vendors.list(actor(req), ws(req), parse(vendorListQuery, req.query))));
  r.post('/vendors', gate(S.vendors, W), async (req, res) => res.status(201).json(await vendors.create(actor(req), ws(req), parse(vendorBody, req.body))));
  r.get('/vendors/:id', gate(S.vendors, R), async (req, res) => res.json(await vendors.get(actor(req), ws(req), id(req))));
  r.patch('/vendors/:id', gate(S.vendors, U), async (req, res) => res.json(await vendors.update(actor(req), ws(req), id(req), parse(vendorPatch, req.body))));
  r.post('/vendors/:id/submit', gate(S.vendors, W), async (req, res) => res.json(await vendors.submit(actor(req), ws(req), id(req))));
  r.post('/vendors/:id/status', gate(S.vendors, U), async (req, res) => res.json(await vendors.setStatus(actor(req), ws(req), id(req), parse(vendorStatusBody, req.body))));
  r.post('/vendors/:id/documents', gate(S.vendors, W), async (req, res) =>
    res.status(201).json(await vendors.addDocument(actor(req), ws(req), id(req), parse(vendorDocumentBody, req.body))));
  r.post('/vendors/:id/documents/:documentId/verify', gate(S.vendors, U), async (req, res) => {
    const body = parse(verifyBody, req.body);
    res.json(await vendors.verifyDocument(actor(req), ws(req), id(req), id(req, 'documentId'), body.verdict, body.note ?? null));
  });
  r.post('/vendors/:id/users', gate(S.vendors, U), async (req, res) => res.status(201).json(await vendors.inviteUser(actor(req), ws(req), id(req), parse(vendorUserBody, req.body))));
  r.delete('/vendors/:id/users/:vendorUserId', gate(S.vendors, U), async (req, res) => res.json(await vendors.disableUser(actor(req), ws(req), id(req), id(req, 'vendorUserId'))));
}
