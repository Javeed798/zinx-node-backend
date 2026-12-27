import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { PeopleAccess } from '../../services/people/people-access.js';
import { loadSettings } from '../../supply/access.js';
import { addDaysIso, audit, money, nextNumber, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { FINANCE_SLUGS as F } from '../common.js';
import { extractDocumentText, parseDocumentText, type ExtractedDocument } from '../receipt-ocr.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const expensePolicyBody = z.object({
  requireReceipt: z.boolean(),
  receiptRequiredAbove: z.coerce.number().min(0).default(0),
  maxClaim: z.coerce.number().positive().nullable().optional(),
  categoryLimits: z.record(z.string(), z.coerce.number().min(0)).default({}),
});

export const confirmExpenseBody = z.object({
  category: z.string().trim().min(1).max(80).optional(),
  amount: z.coerce.number().positive().optional(),
  currency: z.string().trim().length(3).optional(),
  expenseDate: isoDate.optional(),
  description: z.string().trim().min(1).max(2000).optional(),
  employeeId: z.string().uuid().optional(),
});

export const confirmBillBody = z.object({
  vendorId: z.string().uuid(),
  vendorInvoiceNo: z.string().trim().min(1).max(120).optional(),
  invoiceDate: isoDate.optional(),
  dueDate: isoDate.optional(),
  currency: z.string().trim().length(3).optional(),
  description: z.string().trim().min(1).max(500).optional(),
  amount: z.coerce.number().positive().optional(),
  taxAmount: z.coerce.number().min(0).optional(),
});

const CAPTURE_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain']);
const MAX_BYTES = 8 * 1024 * 1024;

type CaptureRow = {
  id: string;
  kind: string;
  employeeId: string | null;
  fileName: string;
  mimeType: string;
  extracted: ExtractedDocument;
  extractedText: string;
  status: string;
  createdBy: string | null;
};

export class CaptureService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly finance: FinanceAccess,
    private readonly people: PeopleAccess,
  ) {}

  private financeAudit(tx: SqlExecutor, scope: FinanceScope, entity: string, entityId: string | null, action: string, data: Record<string, unknown> = {}, ref: string | null = null) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity, entityId, entityRef: ref, action, data });
  }

  async policy(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.finance.scope(tx, actor, workspaceId, F.expenses);
      return this.readPolicy(tx, workspaceId);
    });
  }

  async savePolicy(actor: Actor, workspaceId: string, body: z.infer<typeof expensePolicyBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.finance.scope(tx, actor, workspaceId, F.expenses);
      await tx.query(
        `INSERT INTO fin_expense_policies (workspace_id, require_receipt, receipt_required_above, max_claim, category_limits, updated_by, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6, now())
         ON CONFLICT (workspace_id) DO UPDATE SET require_receipt = EXCLUDED.require_receipt, receipt_required_above = EXCLUDED.receipt_required_above,
           max_claim = EXCLUDED.max_claim, category_limits = EXCLUDED.category_limits, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [workspaceId, body.requireReceipt, money(body.receiptRequiredAbove), body.maxClaim ?? null, JSON.stringify(body.categoryLimits ?? {}), actor.userId],
      );
      await this.financeAudit(tx, scope, 'fin_expense_policy', workspaceId, 'saved', body);
      return this.readPolicy(tx, workspaceId);
    });
  }

  async assertExpensePolicy(tx: SqlExecutor, workspaceId: string, row: { amount: string | number; category: string; receiptRef: string | null; employeeId: string }) {
    const policy = await this.readPolicy(tx, workspaceId);
    const amount = Number(row.amount);
    if (policy.maxClaim !== null && amount > policy.maxClaim) {
      throw new DomainError('EXPENSE_POLICY_MAX', `Claims cannot exceed ${policy.maxClaim}`);
    }
    const needsReceipt = policy.requireReceipt || (policy.receiptRequiredAbove > 0 && amount >= policy.receiptRequiredAbove);
    if (needsReceipt && !row.receiptRef) {
      throw new DomainError('EXPENSE_RECEIPT_REQUIRED', 'Attach a receipt before submitting this claim');
    }
    const limit = policy.categoryLimits[row.category];
    if (limit !== undefined) {
      const [spent] = await tx.query<{ total: number }>(
        `SELECT coalesce(sum(amount),0)::float AS total FROM peo_expenses
          WHERE workspace_id = $1 AND employee_id = $2 AND category = $3 AND deleted_at IS NULL
            AND status IN ('submitted','approved','reimbursed')
            AND expense_date >= date_trunc('month', CURRENT_DATE)`,
        [workspaceId, row.employeeId, row.category],
      );
      if ((spent?.total ?? 0) + amount > limit) {
        throw new DomainError('EXPENSE_POLICY_CATEGORY', `${row.category} is limited to ${limit} this month`);
      }
    }
  }

  async captureExpense(actor: Actor, workspaceId: string, file: Express.Multer.File | undefined) {
    this.assertFile(file);
    const extracted = await this.readFile(file!);
    return this.sql.run(async (tx) => {
      const scope = await this.people.scope(tx, actor, workspaceId, 'people.expenses');
      if (!scope.selfEmployeeId && !scope.isHr) throw new AuthorizationError('NO_EMPLOYEE_PROFILE', 'Employee required');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_document_captures (id, workspace_id, kind, employee_id, file_name, mime_type, size_bytes, file_bytes, extracted_text, extracted, created_by)
         VALUES ($1,$2,'expense',$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [id, workspaceId, scope.selfEmployeeId, file!.originalname.slice(0, 200), file!.mimetype, file!.size, file!.buffer, extracted.text, JSON.stringify(extracted.parsed), actor.userId],
      );
      return this.captureDto(tx, workspaceId, id);
    });
  }

  async listExpenseCaptures(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.people.scope(tx, actor, workspaceId, 'people.expenses');
      const items = await tx.query(
        `SELECT id, file_name AS "fileName", mime_type AS "mimeType", extracted, status, created_at AS "createdAt", expense_id AS "expenseId"
           FROM fin_document_captures
          WHERE workspace_id = $1 AND kind = 'expense' AND status = 'draft'
            AND ($2::uuid IS NULL OR employee_id = $2 OR created_by = $3)
          ORDER BY created_at DESC LIMIT 50`,
        [workspaceId, scope.isHr ? null : scope.selfEmployeeId, actor.userId],
      );
      return { items };
    });
  }

  async confirmExpense(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof confirmExpenseBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.people.scope(tx, actor, workspaceId, 'people.expenses');
      const capture = await this.capture(tx, workspaceId, id, 'expense');
      if (capture.status !== 'draft') throw new ConflictError('CAPTURE_CLOSED', 'This receipt was already used');
      if (!scope.isHr && capture.createdBy !== actor.userId && capture.employeeId !== scope.selfEmployeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Not your receipt');
      }
      let employeeId = body.employeeId ?? capture.employeeId ?? scope.selfEmployeeId;
      if (!employeeId) {
        const own = await tx.query<{ id: string }>(`SELECT id FROM peo_employees WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, actor.userId]);
        employeeId = own[0]?.id ?? null;
      }
      if (!employeeId && scope.isHr) {
        const any = await tx.query<{ id: string }>(`SELECT id FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [workspaceId]);
        employeeId = any[0]?.id ?? null;
      }
      if (!employeeId) throw new AuthorizationError('NO_EMPLOYEE_PROFILE', 'Employee required');
      if (body.employeeId && body.employeeId !== scope.selfEmployeeId) {
        if (scope.level < AccessLevel.UPDATE && !scope.isHr) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Cannot file for another employee');
      }
      const parsed = capture.extracted;
      const amount = body.amount ?? parsed.amount;
      const expenseDate = body.expenseDate ?? parsed.date ?? todayIso();
      const category = body.category ?? parsed.category ?? 'Other';
      const description = body.description ?? parsed.merchant ?? capture.fileName;
      if (!amount) throw new ValidationError({ amount: 'Enter the receipt amount' });
      const expenseId = randomUUID();
      const currency = (body.currency ?? parsed.currency ?? 'INR').toUpperCase();
      await tx.query(
        `INSERT INTO peo_expenses (id, workspace_id, employee_id, category, amount, currency, expense_date, description, receipt_ref, capture_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10)`,
        [expenseId, workspaceId, employeeId, category, money(amount), currency, expenseDate, description, capture.fileName, id],
      );
      await tx.query(`UPDATE fin_document_captures SET status = 'confirmed', expense_id = $2, updated_at = now() WHERE id = $1`, [id, expenseId]);
      return { id: expenseId, captureId: id };
    });
  }

  async captureBill(actor: Actor, workspaceId: string, file: Express.Multer.File | undefined) {
    this.assertFile(file);
    const extracted = await this.readFile(file!);
    return this.sql.run(async (tx) => {
      const scope = await this.finance.scope(tx, actor, workspaceId, F.payables);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_document_captures (id, workspace_id, kind, file_name, mime_type, size_bytes, file_bytes, extracted_text, extracted, created_by)
         VALUES ($1,$2,'bill',$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [id, workspaceId, file!.originalname.slice(0, 200), file!.mimetype, file!.size, file!.buffer, extracted.text, JSON.stringify(extracted.parsed), actor.userId],
      );
      await this.financeAudit(tx, scope, 'fin_document_capture', id, 'captured', { kind: 'bill', fileName: file!.originalname });
      const dto = await this.captureDto(tx, workspaceId, id);
      const vendors = await this.matchVendors(tx, workspaceId, extracted.parsed.vendorName);
      return { ...dto, vendors };
    });
  }

  async listBillCaptures(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.finance.scope(tx, actor, workspaceId, F.payables);
      const items = await tx.query(
        `SELECT id, file_name AS "fileName", extracted, status, created_at AS "createdAt", invoice_id AS "invoiceId"
           FROM fin_document_captures WHERE workspace_id = $1 AND kind = 'bill' AND status = 'draft'
           ORDER BY created_at DESC LIMIT 50`,
        [workspaceId],
      );
      const vendors = await tx.query(`SELECT id, name, code FROM scm_vendors WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY name LIMIT 200`, [workspaceId]);
      return { items, vendors };
    });
  }

  async confirmBill(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof confirmBillBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.finance.scope(tx, actor, workspaceId, F.payables);
      const capture = await this.capture(tx, workspaceId, id, 'bill');
      if (capture.status !== 'draft') throw new ConflictError('CAPTURE_CLOSED', 'This bill was already captured');
      const parsed = capture.extracted;
      const vendor = await tx.query<{ status: string; name: string; currency: string | null; termsDays: number | null }>(
        `SELECT status, name, currency, payment_terms_days AS "termsDays" FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [body.vendorId, workspaceId],
      );
      if (!vendor[0]) throw new ValidationError({ vendorId: 'Unknown vendor' });
      if (['blacklisted', 'offboarded'].includes(vendor[0].status)) throw new ConflictError('VENDOR_NOT_ACTIVE', `${vendor[0].name} is ${vendor[0].status}`);
      const invoiceDate = body.invoiceDate ?? parsed.date ?? todayIso();
      const dueDate = body.dueDate ?? parsed.dueDate ?? addDaysIso(invoiceDate, vendor[0].termsDays ?? 30);
      const amount = body.amount ?? parsed.amount;
      if (!amount) throw new ValidationError({ amount: 'Enter the bill total' });
      const tax = money(body.taxAmount ?? parsed.tax ?? 0);
      const net = money(Math.max(0, amount - tax));
      const vendorInvoiceNo = body.vendorInvoiceNo ?? parsed.invoiceNo ?? `OCR-${id.slice(0, 8).toUpperCase()}`;
      const settings = await loadSettings(tx, workspaceId);
      const number = await nextNumber(tx, scope.organizationId, 'invoice', settings.prefixes);
      const invoiceId = randomUUID();
      const currency = (body.currency ?? parsed.currency ?? vendor[0].currency ?? settings.baseCurrency).toUpperCase();
      try {
        await tx.query(
          `INSERT INTO scm_vendor_invoices (id, organization_id, workspace_id, number, vendor_invoice_no, normalized_no, vendor_id, kind,
                                            invoice_date, due_date, currency, subtotal, discount_total, tax_total, shipping_total, total, amount_paid, status, match_status,
                                            match_summary, source, sync_status, notes, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'invoice',$8,$9,$10,$11,0,$12,0,$13,0,'draft','not_applicable','{}','ocr','not_synced',$14,$15)`,
          [invoiceId, scope.organizationId, workspaceId, number, vendorInvoiceNo, vendorInvoiceNo.toUpperCase().replace(/[^A-Z0-9]/g, ''), body.vendorId,
            invoiceDate, dueDate, currency, net, tax, money(amount), `Captured from ${capture.fileName}`, actor.userId],
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw new ConflictError('DUPLICATE_INVOICE', `Invoice ${vendorInvoiceNo} is already recorded`);
        throw error;
      }
      await tx.query(
        `INSERT INTO scm_invoice_lines (id, invoice_id, description, quantity, unit_price, discount_amount, tax_amount, line_total)
         VALUES ($1,$2,$3,1,$4,0,$5,$6)`,
        [randomUUID(), invoiceId, body.description ?? parsed.merchant ?? capture.fileName, net, tax, money(amount)],
      );
      await tx.query(`UPDATE fin_document_captures SET status = 'confirmed', invoice_id = $2, updated_at = now() WHERE id = $1`, [id, invoiceId]);
      await this.financeAudit(tx, scope, 'invoice', invoiceId, 'ocr_captured', { vendorInvoiceNo, total: amount }, number);
      return { id: invoiceId, number, captureId: id };
    });
  }

  async file(actor: Actor, workspaceId: string, id: string, kind: 'expense' | 'bill') {
    return this.sql.read(async (tx) => {
      if (kind === 'bill') await this.finance.scope(tx, actor, workspaceId, F.payables);
      else await this.people.scope(tx, actor, workspaceId, 'people.expenses');
      const rows = await tx.query<{ fileName: string; mimeType: string; fileBytes: Buffer }>(
        `SELECT file_name AS "fileName", mime_type AS "mimeType", file_bytes AS "fileBytes" FROM fin_document_captures WHERE id = $1 AND workspace_id = $2 AND kind = $3`,
        [id, workspaceId, kind],
      );
      if (!rows[0]) throw new NotFoundError('Capture', id);
      return rows[0];
    });
  }

  private async readPolicy(tx: SqlExecutor, workspaceId: string) {
    const rows = await tx.query<{ requireReceipt: boolean; receiptRequiredAbove: number; maxClaim: number | null; categoryLimits: Record<string, number> }>(
      `SELECT require_receipt AS "requireReceipt", receipt_required_above::float AS "receiptRequiredAbove", max_claim::float AS "maxClaim", category_limits AS "categoryLimits"
         FROM fin_expense_policies WHERE workspace_id = $1`,
      [workspaceId],
    );
    return rows[0] ?? { requireReceipt: false, receiptRequiredAbove: 0, maxClaim: null, categoryLimits: {} };
  }

  private async capture(tx: SqlExecutor, workspaceId: string, id: string, kind: string): Promise<CaptureRow> {
    const rows = await tx.query<CaptureRow>(
      `SELECT id, kind, employee_id AS "employeeId", file_name AS "fileName", mime_type AS "mimeType", extracted, extracted_text AS "extractedText",
              status, created_by AS "createdBy"
         FROM fin_document_captures WHERE id = $1 AND workspace_id = $2 AND kind = $3`,
      [id, workspaceId, kind],
    );
    if (!rows[0]) throw new NotFoundError('Capture', id);
    const extracted = rows[0].extracted;
    return { ...rows[0], extracted: typeof extracted === 'string' ? (JSON.parse(extracted) as ExtractedDocument) : extracted };
  }

  private async captureDto(tx: SqlExecutor, workspaceId: string, id: string) {
    const row = await this.capture(tx, workspaceId, id, (await tx.query<{ kind: string }>(`SELECT kind FROM fin_document_captures WHERE id = $1`, [id]))[0]?.kind ?? 'expense');
    return {
      id: row.id,
      kind: row.kind,
      fileName: row.fileName,
      mimeType: row.mimeType,
      status: row.status,
      extracted: row.extracted,
      extractedText: row.extractedText.slice(0, 4000),
    };
  }

  private async matchVendors(tx: SqlExecutor, workspaceId: string, name: string | null) {
    if (!name) {
      return tx.query(`SELECT id, name, code FROM scm_vendors WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY name LIMIT 20`, [workspaceId]);
    }
    return tx.query(
      `SELECT id, name, code FROM scm_vendors
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' AND (name ILIKE $2 OR legal_name ILIKE $2)
        ORDER BY name LIMIT 10`,
      [workspaceId, `%${name.slice(0, 80)}%`],
    );
  }

  private assertFile(file: Express.Multer.File | undefined): asserts file is Express.Multer.File {
    if (!file) throw new ValidationError({ file: 'Choose a receipt or bill to upload' });
    if (!CAPTURE_MIMES.has(file.mimetype)) throw new ValidationError({ file: 'Upload a PDF, JPG, PNG, WEBP or text receipt' });
    if (file.size === 0) throw new ValidationError({ file: 'The file is empty' });
    if (file.size > MAX_BYTES) throw new ValidationError({ file: 'File must be 8 MB or smaller' });
  }

  private async readFile(file: Express.Multer.File) {
    const extracted = await extractDocumentText(file.buffer, file.mimetype);
    return { text: extracted.text.slice(0, 200_000), engine: extracted.engine, parsed: parseDocumentText(extracted.text || file.originalname) };
  }
}
