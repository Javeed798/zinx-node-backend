import bwipjs from 'bwip-js';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { SUPPLY_SLUGS } from '../common.js';
import type { SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;

export const LABEL_KINDS = ['item', 'asset', 'location', 'warehouse', 'transfer'] as const;
export type LabelKind = (typeof LABEL_KINDS)[number];

export const labelQuery = z.object({
  format: z.enum(['png', 'svg']).default('png'),
  symbology: z.enum(['qr', 'code128', 'datamatrix', 'ean13']).default('qr'),
  scale: z.coerce.number().int().min(1).max(10).default(4),
});

export const labelSheetBody = z.object({
  kind: z.enum(LABEL_KINDS),
  ids: z.array(z.string().uuid()).min(1).max(500),
  layout: z.enum(['a4-24', 'a4-65', 'letter-30', 'single']).default('a4-24'),
  copies: z.number().int().min(1).max(20).default(1),
  includeBarcode: z.boolean().default(true),
});

type LabelData = { id: string; token: string; title: string; subtitle: string; code: string; barcode: string | null };

const LAYOUTS: Record<string, { size: [number, number]; cols: number; rows: number; margin: number; gap: number }> = {
  'a4-24': { size: [595.28, 841.89], cols: 3, rows: 8, margin: 28, gap: 6 },
  'a4-65': { size: [595.28, 841.89], cols: 5, rows: 13, margin: 22, gap: 4 },
  'letter-30': { size: [612, 792], cols: 3, rows: 10, margin: 36, gap: 6 },
  single: { size: [288, 144], cols: 1, rows: 1, margin: 8, gap: 0 },
};

const SLUG_FOR: Record<LabelKind, string> = {
  item: S.items,
  asset: S.assets,
  location: S.warehouses,
  warehouse: S.warehouses,
  transfer: S.transfers,
};

/** QR / barcode rendering and printable label sheets. QR codes encode `<frontend>/s/<token>`, which `decodeScan` understands. */
export class LabelService {
  constructor(private readonly ctx: SupplyContext) {}

  scanUrl(token: string): string {
    return `${this.ctx.frontendUrl.replace(/\/$/, '')}/s/${token}`;
  }

  async image(actor: Actor, workspaceId: string, kind: LabelKind, id: string, query: z.infer<typeof labelQuery>): Promise<{ body: Buffer | string; contentType: string }> {
    const [label] = await this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, SLUG_FOR[kind]);
      this.ctx.access.require(scope, SLUG_FOR[kind], AccessLevel.READ);
      return this.load(tx, workspaceId, kind, [id]);
    });
    if (!label) throw new NotFoundError('Label target', id);
    if (query.symbology === 'qr') {
      const url = this.scanUrl(label.token);
      if (query.format === 'svg') return { body: await QRCode.toString(url, { type: 'svg', margin: 1 }), contentType: 'image/svg+xml' };
      return { body: await QRCode.toBuffer(url, { margin: 1, scale: query.scale }), contentType: 'image/png' };
    }
    const text = query.symbology === 'ean13' ? label.barcode : label.barcode ?? label.code;
    if (!text) throw new ValidationError({ symbology: 'This record has no barcode value' });
    if (query.symbology === 'ean13' && !/^\d{12,13}$/.test(text)) throw new ValidationError({ symbology: 'EAN-13 needs a 12 or 13 digit barcode' });
    const opts = { bcid: query.symbology, text, scale: query.scale, height: 12, includetext: query.symbology !== 'datamatrix', textxalign: 'center' as const };
    if (query.format === 'svg') return { body: bwipjs.toSVG(opts), contentType: 'image/svg+xml' };
    return { body: await bwipjs.toBuffer(opts), contentType: 'image/png' };
  }

  async sheet(actor: Actor, workspaceId: string, input: z.infer<typeof labelSheetBody>): Promise<Buffer> {
    const labels = await this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, SLUG_FOR[input.kind]);
      this.ctx.access.require(scope, SLUG_FOR[input.kind], AccessLevel.READ);
      return this.load(tx, workspaceId, input.kind, input.ids);
    });
    if (labels.length === 0) throw new NotFoundError('Label target');
    const layout = LAYOUTS[input.layout]!;
    const doc = new PDFDocument({ size: layout.size, margin: 0, autoFirstPage: false });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
    const cellW = (layout.size[0] - layout.margin * 2 - layout.gap * (layout.cols - 1)) / layout.cols;
    const cellH = (layout.size[1] - layout.margin * 2 - layout.gap * (layout.rows - 1)) / layout.rows;
    const perPage = layout.cols * layout.rows;
    const queue = labels.flatMap((l) => Array.from({ length: input.copies }, () => l));
    for (const [index, label] of queue.entries()) {
      if (index % perPage === 0) doc.addPage({ size: layout.size, margin: 0 });
      const slot = index % perPage;
      const x = layout.margin + (slot % layout.cols) * (cellW + layout.gap);
      const y = layout.margin + Math.floor(slot / layout.cols) * (cellH + layout.gap);
      await this.drawLabel(doc, label, x, y, cellW, cellH, input.includeBarcode);
    }
    doc.end();
    return done;
  }

  private async drawLabel(doc: PDFKit.PDFDocument, label: LabelData, x: number, y: number, w: number, h: number, includeBarcode: boolean) {
    const pad = Math.min(6, h * 0.06);
    const qrSize = Math.min(h - pad * 2, w * 0.42);
    const qr = await QRCode.toBuffer(this.scanUrl(label.token), { margin: 0, scale: 6, errorCorrectionLevel: 'M' });
    doc.save().roundedRect(x, y, w, h, 3).lineWidth(0.4).strokeColor('#cbd5e1').stroke().restore();
    doc.image(qr, x + pad, y + (h - qrSize) / 2, { width: qrSize, height: qrSize });
    const tx = x + pad * 2 + qrSize;
    const tw = w - (tx - x) - pad;
    const small = h < 70;
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(small ? 6.5 : 8.5)
      .text(label.title, tx, y + pad, { width: tw, height: small ? 16 : 22, ellipsis: true });
    doc.font('Helvetica').fontSize(small ? 5.5 : 7).fillColor('#475569')
      .text(label.subtitle, tx, doc.y + 1, { width: tw, height: small ? 8 : 18, ellipsis: true });
    doc.font('Courier-Bold').fontSize(small ? 6 : 7.5).fillColor('#0f172a').text(label.code, tx, doc.y + 1, { width: tw, lineBreak: false, ellipsis: true });
    if (includeBarcode && !small) {
      const barH = Math.max(0, y + h - pad - (doc.y + 3));
      if (barH > 12) {
        try {
          const png = await bwipjs.toBuffer({ bcid: 'code128', text: label.barcode ?? label.code, scale: 2, height: 8, includetext: false });
          doc.image(png, tx, doc.y + 3, { fit: [tw, barH] });
        } catch {
          // Values code128 cannot encode simply skip the bar.
        }
      }
    }
  }

  private async load(tx: SqlExecutor, workspaceId: string, kind: LabelKind, ids: string[]): Promise<LabelData[]> {
    const order = new Map(ids.map((id, i) => [id, i]));
    let rows: LabelData[];
    switch (kind) {
      case 'item':
        rows = await tx.query<LabelData>(
          `SELECT i.id, i.qr_token AS token, i.name AS title, concat_ws(' · ', c.name, i.brand, i.model_number) AS subtitle, i.sku AS code, i.barcode
             FROM scm_items i LEFT JOIN scm_categories c ON c.id = i.category_id
            WHERE i.workspace_id = $1 AND i.id = ANY($2::uuid[]) AND i.deleted_at IS NULL`,
          [workspaceId, ids],
        );
        break;
      case 'asset':
        rows = await tx.query<LabelData>(
          `SELECT a.id, a.qr_token AS token, a.name AS title, concat_ws(' · ', a.manufacturer, a.model, CASE WHEN a.serial_number IS NOT NULL THEN 'S/N ' || a.serial_number END) AS subtitle,
                  a.asset_tag AS code, NULL::text AS barcode
             FROM peo_assets a WHERE a.workspace_id = $1 AND a.id = ANY($2::uuid[]) AND a.deleted_at IS NULL AND a.qr_token IS NOT NULL`,
          [workspaceId, ids],
        );
        break;
      case 'location':
        rows = await tx.query<LabelData>(
          `SELECT l.id, l.qr_token AS token, coalesce(l.name, l.full_code) AS title, concat_ws(' · ', w.name, l.kind) AS subtitle, l.full_code AS code, NULL::text AS barcode
             FROM scm_locations l JOIN scm_warehouses w ON w.id = l.warehouse_id
            WHERE l.workspace_id = $1 AND l.id = ANY($2::uuid[]) AND l.deleted_at IS NULL`,
          [workspaceId, ids],
        );
        break;
      case 'warehouse':
        rows = await tx.query<LabelData>(
          `SELECT id, qr_token AS token, name AS title, kind AS subtitle, code, NULL::text AS barcode FROM scm_warehouses
            WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
          [workspaceId, ids],
        );
        break;
      case 'transfer':
        rows = await tx.query<LabelData>(
          `SELECT t.id, t.qr_token AS token, t.number AS title, concat_ws(' → ', fw.name, tw.name) AS subtitle, t.number AS code, NULL::text AS barcode
             FROM scm_stock_transfers t JOIN scm_warehouses fw ON fw.id = t.from_warehouse_id JOIN scm_warehouses tw ON tw.id = t.to_warehouse_id
            WHERE t.workspace_id = $1 AND t.id = ANY($2::uuid[]) AND t.qr_token IS NOT NULL`,
          [workspaceId, ids],
        );
        break;
    }
    return rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }
}
