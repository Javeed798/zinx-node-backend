import { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess } from '../../supply/access.js';
import { contains, pageFrom, paged, Params, qty, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { addDays, localDate, safeZone, WorkCalendar, zonedInstant } from '../calendar.js';
import { ISO_DATE, MFG_SLUGS as M, mfgScope, ORDER_SOURCE } from '../common.js';

export const oeeQuery = z.object({
  from: z.string().regex(ISO_DATE).optional(),
  to: z.string().regex(ISO_DATE).optional(),
  workCenterId: z.string().uuid().optional(),
});
export const lotQuery = z.object({
  q: z.string().trim().max(200).optional(),
  itemId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const traceQuery = z.object({
  batchId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  serialNo: z.string().trim().min(1).max(200).optional(),
  itemId: z.string().uuid().optional(),
  direction: z.enum(['backward', 'forward']).default('backward'),
}).refine((q) => q.batchId || q.orderId || (q.serialNo && q.itemId), { message: 'Pick a lot, an order, or an item and serial number', path: ['batchId'] });

const MAX_DEPTH = 10;
const MAX_NODES = 400;
const MINUTE = 60_000;

type Center = { id: string; code: string; name: string; kind: string; hoursPerDay: number; workingDays: number[]; shiftStart: string };

type Bucket = { planned: number; plannedDown: number; unplannedDown: number; run: number; ideal: number; good: number; scrap: number };

const emptyBucket = (): Bucket => ({ planned: 0, plannedDown: 0, unplannedDown: 0, run: 0, ideal: 0, good: 0, scrap: 0 });

function add(a: Bucket, b: Bucket) {
  for (const k of Object.keys(a) as (keyof Bucket)[]) a[k] += b[k];
}

const ratio = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

/**
 * OEE = availability × performance × quality.
 * - availability: share of scheduled shift time (net of planned stops) not lost to unplanned stops;
 * - performance: standard minutes for the units made ÷ minutes operators actually logged;
 * - quality: good units ÷ all units reported.
 * Utilization (logged ÷ available) is reported separately so idle capacity is visible.
 */
export function scoreOee(b: Bucket) {
  const available = b.planned - b.plannedDown;
  const availability = available > 0 ? Math.max(0, available - b.unplannedDown) / available : null;
  const performance = b.run > 0 ? Math.min(1, b.ideal / b.run) : null;
  const quality = b.good + b.scrap > 0 ? b.good / (b.good + b.scrap) : null;
  const oee = availability !== null && performance !== null && quality !== null ? availability * performance * quality : null;
  const pct = (v: number | null) => (v === null ? null : Math.round(v * 1000) / 10);
  return {
    availability: pct(availability), performance: pct(performance), quality: pct(quality), oee: pct(oee),
    utilization: ratio(b.run, available),
    plannedMinutes: Math.round(b.planned), availableMinutes: Math.round(available), unplannedDownMinutes: Math.round(b.unplannedDown),
    plannedDownMinutes: Math.round(b.plannedDown), runMinutes: Math.round(b.run), standardMinutes: Math.round(b.ideal),
    goodQty: qty(b.good), scrapQty: qty(b.scrap),
  };
}

type TraceNode = {
  key: string;
  type: 'lot' | 'order' | 'receipt' | 'outbound';
  id: string | null;
  ref: string | null;
  itemId: string | null;
  itemSku: string | null;
  itemName: string | null;
  batchNo: string | null;
  expiryDate: string | null;
  quantity: number | null;
  status: string | null;
  date: string | null;
  partner: string | null;
  tracked: boolean;
  repeated: boolean;
  children: TraceNode[];
};

type LotRow = { itemId: string; batchId: string | null; itemSku: string; itemName: string; batchNo: string | null; expiryDate: string | null; quantity: number };

/** Shop-floor performance analytics and lot genealogy, both derived from operational records. */
export class InsightsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  private async timeZone(tx: SqlExecutor, workspaceId: string) {
    const [row] = await tx.query<{ tz: string | null }>(`SELECT timezone AS tz FROM core_workspaces WHERE id = $1`, [workspaceId]);
    return safeZone(row?.tz);
  }

  private window(tz: string, query: z.infer<typeof oeeQuery>) {
    const today = localDate(Date.now(), tz);
    const to = query.to && query.to < today ? query.to : today;
    const from = query.from ?? addDays(to, -29);
    if (from > to) throw new ValidationError({ from: 'Start date must be on or before the end date' });
    if (addDays(from, 366) < to) throw new ValidationError({ from: 'Pick a range of at most a year' });
    const days: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
    return { from, to, days, fromMs: zonedInstant(from, '00:00', tz), toMs: Math.min(Date.now(), zonedInstant(addDays(to, 1), '00:00', tz)) };
  }

  async oee(actor: Actor, workspaceId: string, query: z.infer<typeof oeeQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.oee);
      const tz = await this.timeZone(tx, workspaceId);
      const range = this.window(tz, query);
      const centers = await tx.query<Center>(
        `SELECT id, code, name, kind, hours_per_day::float AS "hoursPerDay", working_days::int[] AS "workingDays", shift_start::text AS "shiftStart"
           FROM mfg_work_centers WHERE workspace_id = $1 AND is_active AND kind <> 'subcontract' AND ($2::uuid IS NULL OR id = $2) ORDER BY code`,
        [workspaceId, query.workCenterId ?? null],
      );
      const ids = centers.map((c) => c.id);
      const calendars = new Map(centers.map((c) => [c.id, new WorkCalendar(tz, c.workingDays, c.shiftStart, c.hoursPerDay)]));
      const cells = new Map<string, Bucket>();
      const cell = (centerId: string, day: string) => {
        const k = `${centerId}|${day}`;
        let b = cells.get(k);
        if (!b) cells.set(k, (b = emptyBucket()));
        return b;
      };
      for (const c of centers) {
        const cal = calendars.get(c.id)!;
        for (const day of range.days) {
          const w = cal.window(day);
          if (!w) continue;
          cell(c.id, day).planned += Math.max(0, Math.min(w.end, range.toMs) - w.start) / MINUTE;
        }
      }

      const stops = await tx.query<{ workCenterId: string; start: Date; end: Date | null; planned: boolean; reasonId: string; code: string; name: string; category: string }>(
        `SELECT d.work_center_id AS "workCenterId", d.started_at AS start, d.ended_at AS "end", r.is_planned AS planned, r.id AS "reasonId", r.code, r.name, r.category
           FROM mfg_downtime d JOIN mfg_reason_codes r ON r.id = d.reason_id
          WHERE d.work_center_id = ANY($1::uuid[]) AND d.started_at < $3 AND coalesce(d.ended_at, now()) > $2`,
        [ids, new Date(range.fromMs), new Date(range.toMs)],
      );
      const downtime = new Map<string, { reasonId: string; code: string; name: string; category: string; planned: boolean; minutes: number; events: number }>();
      for (const s of stops) {
        const cal = calendars.get(s.workCenterId)!;
        const from = Math.max(s.start.getTime(), range.fromMs);
        const to = Math.min((s.end ?? new Date()).getTime(), range.toMs);
        let total = 0;
        for (let day = localDate(from, tz); day <= localDate(to, tz); day = addDays(day, 1)) {
          const minutes = cal.overlapMinutes(day, from, to);
          if (!minutes) continue;
          total += minutes;
          const b = cell(s.workCenterId, day);
          if (s.planned) b.plannedDown += minutes;
          else b.unplannedDown += minutes;
        }
        const d = downtime.get(s.reasonId) ?? { reasonId: s.reasonId, code: s.code, name: s.name, category: s.category, planned: s.planned, minutes: 0, events: 0 };
        d.minutes += total;
        d.events += 1;
        downtime.set(s.reasonId, d);
      }

      const logs = await tx.query<{ workCenterId: string; start: Date; end: Date | null; good: number; scrap: number; stdPerUnit: number; reasonId: string | null; code: string | null; name: string | null }>(
        `SELECT l.work_center_id AS "workCenterId", l.started_at AS start, l.ended_at AS "end", l.good_qty::float AS good, l.scrap_qty::float AS scrap,
                (op.planned_minutes / nullif(o.quantity, 0))::float AS "stdPerUnit", r.id AS "reasonId", r.code, r.name
           FROM mfg_time_logs l JOIN mfg_order_operations op ON op.id = l.operation_id JOIN mfg_production_orders o ON o.id = l.order_id
           LEFT JOIN mfg_reason_codes r ON r.id = l.scrap_reason_id
          WHERE l.work_center_id = ANY($1::uuid[]) AND l.started_at < $3 AND coalesce(l.ended_at, now()) > $2`,
        [ids, new Date(range.fromMs), new Date(range.toMs)],
      );
      const scrap = new Map<string, { reasonId: string | null; code: string; name: string; quantity: number; events: number }>();
      for (const l of logs) {
        const from = Math.max(l.start.getTime(), range.fromMs);
        const to = Math.min((l.end ?? new Date()).getTime(), range.toMs);
        const b = cell(l.workCenterId, localDate(l.start.getTime() < range.fromMs ? range.fromMs : l.start.getTime(), tz));
        b.run += Math.max(0, to - from) / MINUTE;
        b.good += l.good;
        b.scrap += l.scrap;
        b.ideal += (l.good + l.scrap) * (l.stdPerUnit ?? 0);
        if (l.scrap > 0) {
          const k = l.reasonId ?? 'none';
          const s = scrap.get(k) ?? { reasonId: l.reasonId, code: l.code ?? '—', name: l.name ?? 'Unspecified', quantity: 0, events: 0 };
          s.quantity += l.scrap;
          s.events += 1;
          scrap.set(k, s);
        }
      }

      const total = emptyBucket();
      const byCenter = centers.map((c) => {
        const b = emptyBucket();
        for (const day of range.days) {
          const x = cells.get(`${c.id}|${day}`);
          if (x) add(b, x);
        }
        add(total, b);
        return { workCenterId: c.id, code: c.code, name: c.name, kind: c.kind, ...scoreOee(b) };
      });
      const trend = range.days.map((day) => {
        const b = emptyBucket();
        for (const c of centers) {
          const x = cells.get(`${c.id}|${day}`);
          if (x) add(b, x);
        }
        const s = scoreOee(b);
        return { date: day, oee: s.oee, availability: s.availability, performance: s.performance, quality: s.quality, runMinutes: s.runMinutes };
      });
      const pareto = <T extends { minutes?: number; quantity?: number }>(rows: T[], by: (r: T) => number) => {
        const sorted = rows.sort((a, b) => by(b) - by(a));
        const sum = sorted.reduce((s, r) => s + by(r), 0);
        let running = 0;
        return sorted.map((r) => {
          running += by(r);
          return { ...r, share: ratio(by(r), sum), cumulative: ratio(running, sum) };
        });
      };
      return {
        from: range.from,
        to: range.to,
        timeZone: tz,
        summary: scoreOee(total),
        workCenters: byCenter.sort((a, b) => (a.oee ?? 101) - (b.oee ?? 101)),
        trend,
        downtimePareto: pareto([...downtime.values()].map((d) => ({ ...d, minutes: Math.round(d.minutes) })), (r) => r.minutes),
        scrapPareto: pareto([...scrap.values()].map((s) => ({ ...s, quantity: qty(s.quantity) })), (r) => r.quantity),
      };
    });
  }

  // ---- traceability

  async lots(actor: Actor, workspaceId: string, query: z.infer<typeof lotQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.traceability);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['b.workspace_id = $1'];
      if (query.itemId) where.push(`b.item_id = ${p.add(query.itemId)}`);
      if (query.q) where.push(`(b.batch_no ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE ${p.add(contains(query.q))} OR b.source_ref ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM scm_batches b JOIN scm_items i ON i.id = b.item_id WHERE ${clause}`, p.values);
      const items = await tx.query(
        `SELECT b.id, b.batch_no AS "batchNo", b.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName", b.manufactured_on::text AS "manufacturedOn",
                b.expiry_date::text AS "expiryDate", b.source_ref AS "sourceRef",
                coalesce((SELECT sum(s.on_hand) FROM scm_stock_balances s WHERE s.batch_id = b.id), 0)::float AS "onHand",
                EXISTS (SELECT 1 FROM scm_stock_ledger l WHERE l.batch_id = b.id AND l.source_type = $${p.values.length + 1} AND l.source_line_id IS NULL AND l.quantity > 0) AS produced,
                b.created_at AS "createdAt"
           FROM scm_batches b JOIN scm_items i ON i.id = b.item_id
          WHERE ${clause} ORDER BY b.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [...p.values, ORDER_SOURCE],
      );
      return paged(items, count?.total ?? 0, page);
    });
  }

  /**
   * Genealogy walks the stock ledger: an order's outputs are its receipts without a material line,
   * its inputs are the net consumption per component lot. Backward goes lot → producing order →
   * component lots → … down to purchase receipts; forward goes lot → consuming orders → output lots →
   * … out to issues, transfers and shipments.
   */
  async trace(actor: Actor, workspaceId: string, query: z.infer<typeof traceQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.traceability);
      const seen = new Set<string>();
      let budget = MAX_NODES;
      const backward = query.direction === 'backward';

      const orderNode = async (orderId: string, quantity: number | null, depth: number): Promise<TraceNode> => {
        const [o] = await tx.query<{ number: string; status: string; itemId: string; sku: string; name: string; completedAt: string | null }>(
          `SELECT o.number, o.status, o.item_id AS "itemId", i.sku, i.name, coalesce(o.completed_at, o.started_at, o.created_at)::date::text AS "completedAt"
             FROM mfg_production_orders o JOIN scm_items i ON i.id = o.item_id WHERE o.id = $1 AND o.workspace_id = $2`,
          [orderId, workspaceId],
        );
        if (!o) throw new NotFoundError('Production order', orderId);
        const key = `order:${orderId}`;
        const node: TraceNode = {
          key, type: 'order', id: orderId, ref: o.number, itemId: o.itemId, itemSku: o.sku, itemName: o.name, batchNo: null, expiryDate: null,
          quantity, status: o.status, date: o.completedAt, partner: null, tracked: true, repeated: seen.has(key), children: [],
        };
        if (node.repeated || depth >= MAX_DEPTH || --budget <= 0) return node;
        seen.add(key);
        const lots = await tx.query<LotRow>(
          backward
            ? `SELECT l.item_id AS "itemId", l.batch_id AS "batchId", i.sku AS "itemSku", i.name AS "itemName", b.batch_no AS "batchNo", b.expiry_date::text AS "expiryDate",
                      (-sum(l.quantity))::float AS quantity
                 FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_batches b ON b.id = l.batch_id
                WHERE l.source_type = $1 AND l.source_id = $2 AND l.source_line_id IS NOT NULL AND l.bucket = 'on_hand'
                GROUP BY l.item_id, l.batch_id, i.sku, i.name, b.batch_no, b.expiry_date HAVING sum(l.quantity) < 0 ORDER BY i.sku`
            : `SELECT l.item_id AS "itemId", l.batch_id AS "batchId", i.sku AS "itemSku", i.name AS "itemName", b.batch_no AS "batchNo", b.expiry_date::text AS "expiryDate",
                      sum(l.quantity)::float AS quantity
                 FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_batches b ON b.id = l.batch_id
                WHERE l.source_type = $1 AND l.source_id = $2 AND l.source_line_id IS NULL AND l.quantity > 0 AND l.bucket = 'on_hand'
                GROUP BY l.item_id, l.batch_id, i.sku, i.name, b.batch_no, b.expiry_date ORDER BY i.sku`,
          [ORDER_SOURCE, orderId],
        );
        for (const lot of lots) node.children.push(await lotNode(lot, depth + 1));
        return node;
      };

      const lotNode = async (lot: LotRow, depth: number): Promise<TraceNode> => {
        const key = `lot:${lot.itemId}:${lot.batchId ?? 'none'}`;
        const node: TraceNode = {
          key, type: 'lot', id: lot.batchId, ref: lot.batchNo, itemId: lot.itemId, itemSku: lot.itemSku, itemName: lot.itemName, batchNo: lot.batchNo,
          expiryDate: lot.expiryDate, quantity: qty(lot.quantity), status: null, date: null, partner: null, tracked: lot.batchId !== null,
          repeated: seen.has(key), children: [],
        };
        if (!lot.batchId || node.repeated || depth >= MAX_DEPTH || --budget <= 0) return node;
        seen.add(key);
        if (backward) {
          const makers = await tx.query<{ orderId: string; quantity: number }>(
            `SELECT source_id AS "orderId", sum(quantity)::float AS quantity FROM scm_stock_ledger
              WHERE batch_id = $1 AND source_type = $2 AND source_line_id IS NULL AND quantity > 0 AND bucket = 'on_hand'
              GROUP BY source_id`,
            [lot.batchId, ORDER_SOURCE],
          );
          for (const m of makers) node.children.push(await orderNode(m.orderId, m.quantity, depth + 1));
          const receipts = await tx.query<{ id: string; number: string; vendor: string; date: string; quantity: number }>(
            `SELECT g.id, g.number, v.name AS vendor, min(l.occurred_at)::date::text AS date, sum(l.quantity)::float AS quantity
               FROM scm_stock_ledger l JOIN scm_goods_receipts g ON g.id = l.source_id JOIN scm_vendors v ON v.id = g.vendor_id
              WHERE l.batch_id = $1 AND l.source_type = 'grn' AND l.quantity > 0 GROUP BY g.id, g.number, v.name ORDER BY date`,
            [lot.batchId],
          );
          for (const r of receipts) {
            node.children.push({
              key: `grn:${r.id}`, type: 'receipt', id: r.id, ref: r.number, itemId: lot.itemId, itemSku: lot.itemSku, itemName: lot.itemName, batchNo: lot.batchNo,
              expiryDate: null, quantity: r.quantity, status: null, date: r.date, partner: r.vendor, tracked: true, repeated: false, children: [],
            });
          }
        } else {
          const consumers = await tx.query<{ orderId: string; quantity: number }>(
            `SELECT source_id AS "orderId", (-sum(quantity))::float AS quantity FROM scm_stock_ledger
              WHERE batch_id = $1 AND source_type = $2 AND source_line_id IS NOT NULL AND bucket = 'on_hand'
              GROUP BY source_id HAVING sum(quantity) < 0`,
            [lot.batchId, ORDER_SOURCE],
          );
          for (const c of consumers) node.children.push(await orderNode(c.orderId, c.quantity, depth + 1));
          const outbound = await tx.query<{ sourceType: string; ref: string | null; sourceId: string | null; date: string; quantity: number }>(
            `SELECT source_type AS "sourceType", source_ref AS ref, source_id AS "sourceId", min(occurred_at)::date::text AS date, (-sum(quantity))::float AS quantity
               FROM scm_stock_ledger
              WHERE batch_id = $1 AND quantity < 0 AND bucket = 'on_hand' AND source_type NOT IN ($2, 'bin_move', 'reservation', 'transfer')
              GROUP BY source_type, source_ref, source_id ORDER BY date LIMIT 100`,
            [lot.batchId, ORDER_SOURCE],
          );
          for (const r of outbound) {
            node.children.push({
              key: `out:${r.sourceType}:${r.sourceId ?? r.ref}`, type: 'outbound', id: r.sourceId, ref: r.ref, itemId: lot.itemId, itemSku: lot.itemSku,
              itemName: lot.itemName, batchNo: lot.batchNo, expiryDate: null, quantity: r.quantity, status: r.sourceType.replace(/_/g, ' '), date: r.date,
              partner: null, tracked: true, repeated: false, children: [],
            });
          }
        }
        return node;
      };

      const batchLot = async (batchId: string): Promise<LotRow> => {
        const [b] = await tx.query<LotRow>(
          `SELECT b.item_id AS "itemId", b.id AS "batchId", i.sku AS "itemSku", i.name AS "itemName", b.batch_no AS "batchNo", b.expiry_date::text AS "expiryDate",
                  coalesce((SELECT sum(s.on_hand) FROM scm_stock_balances s WHERE s.batch_id = b.id), 0)::float AS quantity
             FROM scm_batches b JOIN scm_items i ON i.id = b.item_id WHERE b.id = $1 AND b.workspace_id = $2`,
          [batchId, workspaceId],
        );
        if (!b) throw new NotFoundError('Lot', batchId);
        return b;
      };

      let root: TraceNode;
      if (query.batchId) root = await lotNode(await batchLot(query.batchId), 0);
      else if (query.orderId) root = await orderNode(query.orderId, null, 0);
      else {
        const [hit] = await tx.query<{ orderId: string | null; batchId: string | null }>(
          `SELECT (SELECT l.source_id FROM scm_stock_ledger l WHERE l.item_id = s.item_id AND l.source_type = $3 AND l.source_line_id IS NULL
                     AND l.quantity > 0 AND $2 = ANY(l.serial_nos) ORDER BY l.seq LIMIT 1) AS "orderId", s.batch_id AS "batchId"
             FROM scm_serials s WHERE s.item_id = $1 AND lower(s.serial_no) = lower($2)`,
          [query.itemId, query.serialNo, ORDER_SOURCE],
        );
        if (!hit) throw new NotFoundError('Serial number', query.serialNo!);
        if (backward && hit.orderId) root = await orderNode(hit.orderId, 1, 0);
        else if (hit.batchId) root = await lotNode(await batchLot(hit.batchId), 0);
        else if (hit.orderId) root = await orderNode(hit.orderId, 1, 0);
        else throw new ValidationError({ serialNo: 'This serial was not produced in a tracked lot or order, so it has no genealogy' });
      }

      const count = (n: TraceNode): { orders: number; lots: number; receipts: number; outbound: number } => {
        const acc = { orders: n.type === 'order' ? 1 : 0, lots: n.type === 'lot' ? 1 : 0, receipts: n.type === 'receipt' ? 1 : 0, outbound: n.type === 'outbound' ? 1 : 0 };
        for (const c of n.children) {
          const x = count(c);
          acc.orders += x.orders; acc.lots += x.lots; acc.receipts += x.receipts; acc.outbound += x.outbound;
        }
        return acc;
      };
      return { direction: query.direction, root, totals: count(root), truncated: budget <= 0, asOf: todayIso() };
    });
  }
}
