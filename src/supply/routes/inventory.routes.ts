import { type Router } from 'express';
import { z } from 'zod';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import {
  type CatalogService,
  categoryBody,
  conversionBody,
  itemBody,
  itemListQuery,
  itemPatch,
  uomBody,
  variantBody,
} from '../services/catalog.service.js';
import { LABEL_KINDS, labelQuery, labelSheetBody, type LabelService } from '../services/labels.service.js';
import type { ProcurementService } from '../services/procurement.service.js';
import {
  adjustmentBody,
  balanceQuery,
  binMoveBody,
  countBody,
  countRecordBody,
  dispatchBody,
  docListQuery,
  issueBody,
  ledgerQuery,
  pickBody,
  receiveTransferBody,
  reservationBody,
  type StockService,
  transferBody,
} from '../services/stock.service.js';
import { bulkLocationsBody, locationBody, warehouseBody, type WarehouseService } from '../services/warehouse.service.js';
import { optionalReasonBody, parse, type RouteKit, sendBuffer } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

const startCountBody = z.object({ itemIds: z.array(z.string().uuid()).max(5000).optional() });
const reservationListQuery = docListQuery.extend({ itemId: z.string().uuid().optional() });
const scanQuery = z.object({ code: z.string().trim().min(1).max(500) });
const fromReorderBody = z.object({ suggestionIds: z.array(z.string().uuid()).min(1).max(200) });

export function mountInventoryRoutes(
  r: Router,
  k: RouteKit,
  s: { catalog: CatalogService; warehouses: WarehouseService; stock: StockService; labels: LabelService; procurement: ProcurementService },
): void {
  const { gate, actor, ws, id } = k;
  const { catalog, warehouses, stock, labels, procurement } = s;

  // ---- catalog
  r.get('/uoms', gate(S.items, R), async (req, res) => res.json(await catalog.uoms(actor(req), ws(req))));
  r.post('/uoms', gate(S.items, U), async (req, res) => res.status(201).json(await catalog.createUom(actor(req), ws(req), parse(uomBody, req.body))));
  r.put('/uoms/:id', gate(S.items, U), async (req, res) =>
    res.json(await catalog.updateUom(actor(req), ws(req), id(req), parse(uomBody.extend({ isActive: z.boolean().default(true) }), req.body))));
  r.post('/uom-conversions', gate(S.items, U), async (req, res) => res.status(201).json(await catalog.createConversion(actor(req), ws(req), parse(conversionBody, req.body))));
  r.get('/categories', gate(S.items, R), async (req, res) => res.json(await catalog.categories(actor(req), ws(req))));
  r.post('/categories', gate(S.items, W), async (req, res) => res.status(201).json(await catalog.saveCategory(actor(req), ws(req), null, parse(categoryBody, req.body))));
  r.put('/categories/:id', gate(S.items, U), async (req, res) => res.json(await catalog.saveCategory(actor(req), ws(req), id(req), parse(categoryBody, req.body))));
  r.delete('/categories/:id', gate(S.items, U), async (req, res) => {
    await catalog.removeCategory(actor(req), ws(req), id(req));
    res.status(204).end();
  });

  // Request forms in employee self-service pick from the catalogue; the service allows `people.my-resources`.
  r.get('/me/catalog', async (req, res) => res.json(await catalog.list(actor(req), ws(req), parse(itemListQuery, req.query))));
  r.get('/items', gate(S.items, R), async (req, res) => res.json(await catalog.list(actor(req), ws(req), parse(itemListQuery, req.query))));
  r.post('/items', gate(S.items, W), async (req, res) => res.status(201).json(await catalog.create(actor(req), ws(req), parse(itemBody, req.body))));
  r.get('/items/:id/insight', gate(S.items, R), async (req, res) => res.json(await catalog.insight(actor(req), ws(req), id(req))));
  r.get('/items/:id', gate(S.items, R), async (req, res) => res.json(await catalog.get(actor(req), ws(req), id(req))));
  r.patch('/items/:id', gate(S.items, U), async (req, res) => res.json(await catalog.update(actor(req), ws(req), id(req), parse(itemPatch, req.body))));
  r.delete('/items/:id', gate(S.items, U), async (req, res) => res.json(await catalog.archive(actor(req), ws(req), id(req))));
  r.post('/items/:id/variants', gate(S.items, W), async (req, res) => res.status(201).json(await catalog.addVariant(actor(req), ws(req), id(req), parse(variantBody, req.body))));

  // ---- scanning & labels
  r.get('/scan', gate(S.scanner, R), async (req, res) => res.json(await catalog.lookup(actor(req), ws(req), parse(scanQuery, req.query).code)));
  r.get('/labels/:kind/:id', async (req, res) => {
    const kind = parse(z.enum(LABEL_KINDS), req.params.kind);
    const out = await labels.image(actor(req), ws(req), kind, id(req), parse(labelQuery, req.query));
    sendBuffer(res, out.body, out.contentType, null);
  });
  r.post('/labels/sheet', async (req, res) => {
    const body = parse(labelSheetBody, req.body);
    sendBuffer(res, await labels.sheet(actor(req), ws(req), body), 'application/pdf', `labels-${body.kind}.pdf`);
  });

  // ---- warehouses & bins
  r.get('/warehouses', gate(S.warehouses, R), async (req, res) => res.json(await warehouses.list(actor(req), ws(req))));
  r.post('/warehouses', gate(S.warehouses, W), async (req, res) => res.status(201).json(await warehouses.save(actor(req), ws(req), null, parse(warehouseBody, req.body))));
  r.get('/warehouses/:id/insight', gate(S.warehouses, R), async (req, res) => res.json(await warehouses.insight(actor(req), ws(req), id(req))));
  r.get('/warehouses/:id', gate(S.warehouses, R), async (req, res) => res.json(await warehouses.get(actor(req), ws(req), id(req))));
  r.put('/warehouses/:id', gate(S.warehouses, U), async (req, res) => res.json(await warehouses.save(actor(req), ws(req), id(req), parse(warehouseBody, req.body))));
  r.delete('/warehouses/:id', gate(S.warehouses, U), async (req, res) => {
    await warehouses.remove(actor(req), ws(req), id(req));
    res.status(204).end();
  });
  r.get('/warehouses/:id/locations', gate(S.warehouses, R), async (req, res) => res.json(await warehouses.locations(actor(req), ws(req), id(req))));
  r.post('/warehouses/:id/locations', gate(S.warehouses, W), async (req, res) =>
    res.status(201).json(await warehouses.saveLocation(actor(req), ws(req), id(req), null, parse(locationBody, req.body))));
  r.post('/warehouses/:id/locations/bulk', gate(S.warehouses, W), async (req, res) =>
    res.status(201).json(await warehouses.bulkLocations(actor(req), ws(req), id(req), parse(bulkLocationsBody, req.body))));
  r.put('/warehouses/:id/locations/:locationId', gate(S.warehouses, U), async (req, res) =>
    res.json(await warehouses.saveLocation(actor(req), ws(req), id(req), id(req, 'locationId'), parse(locationBody, req.body))));
  r.delete('/warehouses/:id/locations/:locationId', gate(S.warehouses, U), async (req, res) => {
    await warehouses.removeLocation(actor(req), ws(req), id(req), id(req, 'locationId'));
    res.status(204).end();
  });

  // ---- stock
  r.get('/stock', gate(S.stock, R), async (req, res) => res.json(await stock.balances(actor(req), ws(req), parse(balanceQuery, req.query))));
  r.get('/ledger', gate(S.stock, R), async (req, res) => res.json(await stock.ledgerEntries(actor(req), ws(req), parse(ledgerQuery, req.query))));
  r.get('/putaway', gate(S.stock, R), async (req, res) => res.json(await stock.putawayQueue(actor(req), ws(req))));
  r.post('/putaway', gate(S.stock, R), async (req, res) => res.status(201).json(await stock.putaway(actor(req), ws(req), parse(binMoveBody, req.body))));
  r.post('/stock/bin-moves', gate(S.stock, W), async (req, res) => res.status(201).json(await stock.binMove(actor(req), ws(req), parse(binMoveBody, req.body))));

  r.get('/adjustments/shrinkage', gate(S.adjustments, R), async (req, res) =>
    res.json(await stock.shrinkage(actor(req), ws(req), parse(z.object({ days: z.coerce.number().int().min(7).max(365).default(90) }), req.query).days)));
  r.get('/adjustments', gate(S.adjustments, R), async (req, res) => res.json(await stock.listAdjustments(actor(req), ws(req), parse(docListQuery, req.query))));
  r.post('/adjustments', gate(S.adjustments, W), async (req, res) => res.status(201).json(await stock.createAdjustment(actor(req), ws(req), parse(adjustmentBody, req.body))));
  r.get('/adjustments/:id', gate(S.adjustments, R), async (req, res) => res.json(await stock.getAdjustment(actor(req), ws(req), id(req))));
  r.post('/adjustments/:id/submit', gate(S.adjustments, W), async (req, res) => res.json(await stock.submitAdjustment(actor(req), ws(req), id(req))));
  r.post('/adjustments/:id/cancel', gate(S.adjustments, W), async (req, res) => res.json(await stock.cancelAdjustment(actor(req), ws(req), id(req))));

  r.get('/reservations', gate(S.reservations, R), async (req, res) => res.json(await stock.listReservations(actor(req), ws(req), parse(reservationListQuery, req.query))));
  r.post('/reservations', gate(S.reservations, W), async (req, res) => res.status(201).json(await stock.createReservation(actor(req), ws(req), parse(reservationBody, req.body))));
  r.post('/reservations/:id/release', gate(S.reservations, W), async (req, res) =>
    res.json(await stock.releaseReservation(actor(req), ws(req), id(req), parse(optionalReasonBody, req.body ?? {}).reason ?? null)));

  r.get('/transfers', gate(S.transfers, R), async (req, res) => res.json(await stock.listTransfers(actor(req), ws(req), parse(docListQuery, req.query))));
  r.post('/transfers', gate(S.transfers, W), async (req, res) => res.status(201).json(await stock.createTransfer(actor(req), ws(req), parse(transferBody, req.body))));
  r.get('/transfers/:id', gate(S.transfers, R), async (req, res) => res.json(await stock.getTransfer(actor(req), ws(req), id(req))));
  r.post('/transfers/:id/submit', gate(S.transfers, W), async (req, res) => res.json(await stock.submitTransfer(actor(req), ws(req), id(req))));
  r.post('/transfers/:id/dispatch', gate(S.transfers, W), async (req, res) => res.json(await stock.dispatchTransfer(actor(req), ws(req), id(req), parse(dispatchBody, req.body))));
  r.post('/transfers/:id/receive', gate(S.transfers, W), async (req, res) => res.json(await stock.receiveTransfer(actor(req), ws(req), id(req), parse(receiveTransferBody, req.body))));
  r.post('/transfers/:id/cancel', gate(S.transfers, W), async (req, res) => {
    await stock.cancelTransfer(actor(req), ws(req), id(req), parse(optionalReasonBody, req.body ?? {}).reason ?? null);
    res.status(204).end();
  });

  r.get('/counts', gate(S.counts, R), async (req, res) => res.json(await stock.listCounts(actor(req), ws(req), parse(docListQuery, req.query))));
  r.post('/counts', gate(S.counts, W), async (req, res) => res.status(201).json(await stock.createCount(actor(req), ws(req), parse(countBody, req.body))));
  r.get('/counts/:id', gate(S.counts, R), async (req, res) => res.json(await stock.getCount(actor(req), ws(req), id(req))));
  r.post('/counts/:id/start', gate(S.counts, W), async (req, res) => res.json(await stock.startCount(actor(req), ws(req), id(req), parse(startCountBody, req.body ?? {}).itemIds)));
  r.post('/counts/:id/record', gate(S.counts, W), async (req, res) => res.json(await stock.recordCount(actor(req), ws(req), id(req), parse(countRecordBody, req.body))));
  r.post('/counts/:id/submit', gate(S.counts, W), async (req, res) => res.json(await stock.submitCount(actor(req), ws(req), id(req))));
  r.post('/counts/:id/post', gate(S.counts, U), async (req, res) => res.json(await stock.postCount(actor(req), ws(req), id(req))));
  r.post('/counts/:id/cancel', gate(S.counts, W), async (req, res) => res.json(await stock.cancelCount(actor(req), ws(req), id(req))));

  r.get('/issues', gate(S.fulfillment, R), async (req, res) => res.json(await stock.listIssues(actor(req), ws(req), parse(docListQuery, req.query))));
  r.post('/issues', gate(S.fulfillment, W), async (req, res) => res.status(201).json(await stock.createIssue(actor(req), ws(req), parse(issueBody, req.body))));
  r.get('/issues/:id', gate(S.fulfillment, R), async (req, res) => res.json(await stock.getIssue(actor(req), ws(req), id(req))));
  r.post('/issues/:id/pick', gate(S.fulfillment, W), async (req, res) => res.json(await stock.pickIssue(actor(req), ws(req), id(req), parse(pickBody, req.body))));
  r.post('/issues/:id/pack', gate(S.fulfillment, W), async (req, res) => res.json(await stock.packIssue(actor(req), ws(req), id(req))));
  r.post('/issues/:id/complete', gate(S.fulfillment, W), async (req, res) => res.json(await stock.completeIssue(actor(req), ws(req), id(req))));
  r.post('/issues/:id/cancel', gate(S.fulfillment, W), async (req, res) => res.json(await stock.cancelIssue(actor(req), ws(req), id(req))));

  r.get('/reorder-suggestions', gate(S.stock, R), async (req, res) => res.json(await stock.reorderSuggestions(actor(req), ws(req))));
  r.post('/reorder-suggestions/:id/dismiss', gate(S.stock, W), async (req, res) => res.json(await stock.dismissSuggestion(actor(req), ws(req), id(req))));
  r.post('/reorder-suggestions/requisition', gate(S.requisitions, W), async (req, res) =>
    res.status(201).json(await procurement.fromReorder(actor(req), ws(req), parse(fromReorderBody, req.body).suggestionIds)));
}

