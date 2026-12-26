import { randomUUID } from 'node:crypto';

import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { addDaysIso, money, nextNumber } from '../supply/common.js';
import type { FinanceSettings } from './access.js';
import { SOURCE_TYPES } from './common.js';
import { convertLines, rateFor } from './fx.js';
import { createJournal, ensureSystemAccount, type JournalLineInput, openDate, reverseJournal } from './journal.js';

export const REV_METHODS = ['daily', 'monthly'] as const;
export type RevMethod = (typeof REV_METHODS)[number];
export type RevSourceKind = 'invoice' | 'credit_note' | 'manual';

const DAY_MS = 86_400_000;
const PREFIXES = { fin_rev_schedule: 'RS' };
const BATCH = 1000;

/** Days from `start` to `end`, both included. */
export function daysInclusive(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS) + 1;
}

function monthEnd(iso: string): string {
  const [y, m] = iso.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/**
 * Splits `amount` over the calendar months the service period touches. `daily` weights each month by the
 * days it covers (ratable recognition); `monthly` gives every touched month an equal share. Rounding lands
 * on the last month so the lines always sum to the amount exactly.
 */
export function splitSchedule(amount: number, start: string, end: string, method: RevMethod) {
  if (end < start) throw new ValidationError({ endDate: 'The service period ends before it starts' });
  const chunks: { periodStart: string; periodEnd: string; days: number }[] = [];
  for (let cursor = start; cursor <= end; ) {
    const stop = monthEnd(cursor) < end ? monthEnd(cursor) : end;
    chunks.push({ periodStart: cursor, periodEnd: stop, days: daysInclusive(cursor, stop) });
    cursor = addDaysIso(stop, 1);
  }
  if (chunks.length > 120) throw new ValidationError({ endDate: 'A revenue schedule can span at most 10 years' });
  const total = daysInclusive(start, end);
  let left = money(amount);
  return chunks.map((c, i) => {
    const share = i === chunks.length - 1 ? left : money(method === 'daily' ? (amount * c.days) / total : amount / chunks.length);
    left = money(left - share);
    return { periodStart: c.periodStart, periodEnd: c.periodEnd, amount: share };
  });
}

export type ScheduleInput = {
  organizationId: string;
  workspaceId: string;
  sourceKind: RevSourceKind;
  invoiceId?: string | null;
  creditNoteId?: string | null;
  subscriptionId?: string | null;
  companyId?: string | null;
  description: string;
  /** Signed net amount: negative for credit notes. */
  amount: number;
  currency: string;
  startDate: string;
  endDate: string;
  method?: RevMethod;
  revenueAccountId?: string | null;
  documentDate: string;
  userId: string | null;
};

/** Records a schedule and its monthly lines; nothing is posted until the next recognition run. */
export async function createRevenueSchedule(tx: SqlExecutor, input: ScheduleInput): Promise<{ id: string; number: string }> {
  const amount = money(input.amount);
  if (amount === 0) throw new ValidationError({ amount: 'Nothing to defer' });
  const method = input.method ?? 'daily';
  const lines = splitSchedule(amount, input.startDate, input.endDate, method);
  const id = randomUUID();
  const number = await nextNumber(tx, input.organizationId, 'fin_rev_schedule', PREFIXES);
  await tx.query(
    `INSERT INTO fin_rev_schedules (id, organization_id, workspace_id, number, source_kind, invoice_id, credit_note_id, subscription_id, company_id,
                                    description, amount, currency, start_date, end_date, method, revenue_account_id, document_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      id, input.organizationId, input.workspaceId, number, input.sourceKind, input.invoiceId ?? null, input.creditNoteId ?? null,
      input.subscriptionId ?? null, input.companyId ?? null, input.description.slice(0, 500), amount, input.currency.toUpperCase(),
      input.startDate, input.endDate, method, input.revenueAccountId ?? null, input.documentDate, input.userId,
    ],
  );
  for (const [i, l] of lines.entries()) {
    await tx.query(
      `INSERT INTO fin_rev_schedule_lines (id, schedule_id, workspace_id, line_no, period_start, period_end, amount) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), id, input.workspaceId, i + 1, l.periodStart, l.periodEnd, l.amount],
    );
  }
  return { id, number };
}

export type RecognitionResult = { deferred: number; recognized: number; recognizedAmount: number; cancelled: number; skippedCurrency: number };

type ScheduleRow = {
  id: string; number: string; amount: number; currency: string; documentDate: string; description: string; revenueAccountId: string | null;
};

const dr = (accountId: string, amount: number, description: string): JournalLineInput => ({ accountId, debit: amount, credit: 0, description });
const cr = (accountId: string, amount: number, description: string): JournalLineInput => ({ accountId, debit: 0, credit: amount, description });

/** Revenue → deferred revenue (or back, for a negative amount). Recognition is the same move the other way. */
function move(from: string, to: string, signed: number, description: string): JournalLineInput[] {
  const amount = Math.abs(signed);
  return signed > 0 ? [dr(from, amount, description), cr(to, amount, description)] : [dr(to, amount, description), cr(from, amount, description)];
}

/** Reverses everything a schedule has posted and marks it cancelled; the source invoice then stands as booked. */
export async function cancelRevenueSchedule(
  tx: SqlExecutor, workspaceId: string, scheduleId: string, date: string, userId: string | null, reason: string,
): Promise<void> {
  const entries = await tx.query<{ id: string }>(
    `SELECT j.id FROM fin_journal_entries j
      WHERE j.workspace_id = $1 AND j.status = 'posted'
        AND (j.id = (SELECT deferral_entry_id FROM fin_rev_schedules WHERE id = $2)
             OR j.id IN (SELECT entry_id FROM fin_rev_schedule_lines WHERE schedule_id = $2 AND entry_id IS NOT NULL))`,
    [workspaceId, scheduleId],
  );
  for (const e of entries) await reverseJournal(tx, workspaceId, e.id, date, userId, null);
  await tx.query(
    `UPDATE fin_rev_schedules SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, updated_at = now() WHERE id = $1`,
    [scheduleId, reason],
  );
}

/**
 * Brings the books up to date for `asOf`: defers newly invoiced amounts on their document date, releases every
 * month that has ended, and unwinds schedules whose invoice or credit note was voided. Foreign-currency schedules
 * use the spot rate on the document date for every line, so deferred revenue clears to exactly zero.
 */
export async function runRecognition(
  tx: SqlExecutor, organizationId: string, workspaceId: string, settings: FinanceSettings, asOf: string, userId: string | null,
): Promise<RecognitionResult> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-rev:' || $1))`, [workspaceId]);
  const result: RecognitionResult = { deferred: 0, recognized: 0, recognizedAmount: 0, cancelled: 0, skippedCurrency: 0 };
  const base = settings.baseCurrency.toUpperCase();
  const today = openDate(asOf, settings.lockDate);

  const dead = await tx.query<{ id: string }>(
    `SELECT s.id FROM fin_rev_schedules s
       LEFT JOIN crm_invoices v ON v.id = s.invoice_id
       LEFT JOIN sls_credit_notes n ON n.id = s.credit_note_id
      WHERE s.workspace_id = $1 AND s.status <> 'cancelled'
        AND ((s.invoice_id IS NOT NULL AND (v.deleted_at IS NOT NULL OR v.status IN ('void','draft')))
          OR (s.credit_note_id IS NOT NULL AND n.status = 'void'))
      LIMIT ${BATCH}`,
    [workspaceId],
  );
  for (const s of dead) {
    await cancelRevenueSchedule(tx, workspaceId, s.id, today, userId, 'Source document voided');
    result.cancelled++;
  }

  const schedules = await tx.query<ScheduleRow & { posted: boolean }>(
    `SELECT s.id, s.number, s.amount::float AS amount, s.currency, s.document_date::text AS "documentDate", s.description,
            s.revenue_account_id AS "revenueAccountId", s.deferral_entry_id IS NOT NULL AS posted
       FROM fin_rev_schedules s
      WHERE s.workspace_id = $1 AND s.status = 'active'
        AND (s.deferral_entry_id IS NULL AND s.document_date <= $2
             OR EXISTS (SELECT 1 FROM fin_rev_schedule_lines l WHERE l.schedule_id = s.id AND l.recognized_on IS NULL AND l.period_end <= $2))
      ORDER BY s.document_date, s.number LIMIT ${BATCH}`,
    [workspaceId, asOf],
  );
  if (!schedules.length) return result;
  const deferredAcc = await ensureSystemAccount(tx, workspaceId, 'deferred_revenue');
  const revenueAcc = await ensureSystemAccount(tx, workspaceId, 'revenue');

  for (const s of schedules) {
    let rate: number | null = null;
    if (s.currency !== base) {
      rate = (await rateFor(tx, organizationId, s.currency, base, s.documentDate))?.rate ?? null;
      if (!rate) {
        result.skippedCurrency++;
        continue;
      }
    }
    const fx = rate ? { txnCurrency: s.currency, exchangeRate: rate } : {};
    const lines = (raw: JournalLineInput[]) => (rate ? convertLines(raw, rate) : raw);
    // Invoices credit the system revenue account, so the deferral takes it from there; recognition may land elsewhere.
    const revenue = s.revenueAccountId ?? revenueAcc;

    if (!s.posted) {
      const entry = await createJournal(tx, {
        ...fx, organizationId, workspaceId, currency: base, status: 'posted', userId,
        entryDate: openDate(s.documentDate, settings.lockDate),
        memo: `Defer revenue ${s.number} · ${s.description}`.slice(0, 1000),
        lines: lines(move(revenueAcc, deferredAcc, s.amount, `Deferred ${s.number}`)),
        sourceType: SOURCE_TYPES.revenueDeferral, sourceId: s.id, sourceRef: s.number,
      });
      await tx.query(`UPDATE fin_rev_schedules SET deferral_entry_id = $2, updated_at = now() WHERE id = $1`, [s.id, entry.id]);
      result.deferred++;
    }

    const due = await tx.query<{ id: string; lineNo: number; periodStart: string; periodEnd: string; amount: number }>(
      `SELECT id, line_no AS "lineNo", period_start::text AS "periodStart", period_end::text AS "periodEnd", amount::float AS amount
         FROM fin_rev_schedule_lines WHERE schedule_id = $1 AND recognized_on IS NULL AND period_end <= $2 ORDER BY line_no`,
      [s.id, asOf],
    );
    for (const l of due) {
      if (l.amount !== 0) {
        const entry = await createJournal(tx, {
          ...fx, organizationId, workspaceId, currency: base, status: 'posted', userId,
          entryDate: openDate(l.periodEnd, settings.lockDate),
          memo: `Recognize revenue ${s.number} · ${l.periodStart} to ${l.periodEnd}`,
          lines: lines(move(deferredAcc, revenue, l.amount, `Recognized ${s.number} #${l.lineNo}`)),
          sourceType: SOURCE_TYPES.revenueRecognition, sourceId: l.id, sourceRef: s.number,
        });
        await tx.query(`UPDATE fin_rev_schedule_lines SET recognized_on = $2, entry_id = $3 WHERE id = $1`, [l.id, l.periodEnd, entry.id]);
      } else {
        await tx.query(`UPDATE fin_rev_schedule_lines SET recognized_on = $2 WHERE id = $1`, [l.id, l.periodEnd]);
      }
      result.recognized++;
      result.recognizedAmount = money(result.recognizedAmount + l.amount);
    }
    await tx.query(
      `UPDATE fin_rev_schedules SET status = 'completed', updated_at = now()
        WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM fin_rev_schedule_lines WHERE schedule_id = $1 AND recognized_on IS NULL)`,
      [s.id],
    );
  }
  return result;
}
