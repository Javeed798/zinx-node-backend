import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { addDaysIso, audit, money, nextNumber, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { DEFAULT_CHART, FINANCE_SLUGS as F, SOURCE_TYPES, type SystemKey } from '../common.js';
import { convertLines, type RateType, rateFor, requireRate } from '../fx.js';
import { assertAccounts, assertOpenPeriod, createJournal, ensureSystemAccount, type JournalLineInput, reverseJournal } from '../journal.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const currencyCode = z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code').transform((v) => v.toUpperCase());
const IC_PREFIX = { fin_intercompany: 'IC' };

export const rateBody = z
  .object({
    fromCurrency: currencyCode,
    toCurrency: currencyCode,
    rateDate: isoDate,
    rate: z.coerce.number().positive().max(1e9),
    rateType: z.enum(['spot', 'average']).default('spot'),
    source: z.string().trim().max(80).nullable().optional(),
  })
  .refine((v) => v.fromCurrency !== v.toCurrency, { message: 'Pick two different currencies', path: ['toCurrency'] });
export const ratesImportBody = z.object({ rates: z.array(rateBody).min(1).max(2000) });
export const ratesQuery = z.object({
  currency: currencyCode.optional(),
  rateType: z.enum(['spot', 'average']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});
export const convertQuery = z.object({
  from: currencyCode,
  to: currencyCode,
  date: isoDate.optional(),
  amount: z.coerce.number().min(0).max(1e13).default(1),
  rateType: z.enum(['spot', 'average']).default('spot'),
});

export const entityPatch = z.object({
  legalName: z.string().trim().max(200).nullable().optional(),
  shortCode: z.string().trim().max(12).nullable().optional(),
  taxId: z.string().trim().max(60).nullable().optional(),
  registrationNo: z.string().trim().max(60).nullable().optional(),
  country: z.string().trim().max(60).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  parentWorkspaceId: z.string().uuid().nullable().optional(),
  ownershipPct: z.coerce.number().gt(0).max(100).optional(),
  consolidationMethod: z.enum(['full', 'equity', 'none']).optional(),
});

export const revaluationQuery = z.object({ asOf: isoDate.optional() });
export const revaluationBody = z.object({ asOf: isoDate, memo: z.string().trim().max(500).nullable().optional() });

export const intercompanyBody = z.object({
  toWorkspaceId: z.string().uuid(),
  txnDate: isoDate,
  currency: currencyCode.optional(),
  amount: z.coerce.number().positive().max(1e13),
  memo: z.string().trim().max(500).nullable().optional(),
  fromAccountId: z.string().uuid(),
  toAccountId: z.string().uuid(),
});
export const intercompanyQuery = z.object({
  direction: z.enum(['all', 'outgoing', 'incoming']).default('all'),
  status: z.enum(['posted', 'reversed']).optional(),
  counterpartyId: z.string().uuid().optional(),
});
export const intercompanyReverseBody = z.object({ entryDate: isoDate.optional(), reason: z.string().trim().min(3).max(500) });

export const consolidationQuery = z.object({
  statement: z.enum(['pl', 'bs', 'tb']).default('pl'),
  from: isoDate.optional(),
  to: isoDate.optional(),
  asOf: isoDate.optional(),
});

type EntityRow = {
  workspaceId: string;
  name: string;
  legalName: string | null;
  shortCode: string | null;
  taxId: string | null;
  registrationNo: string | null;
  country: string | null;
  address: string | null;
  parentWorkspaceId: string | null;
  ownershipPct: number;
  consolidationMethod: 'full' | 'equity' | 'none';
  baseCurrency: string | null;
  accessible: boolean;
  financeEnabled: boolean;
};

type Balance = { code: string; name: string; accountType: string; net: number; ic: number };

type ConsolidatedRow = {
  code: string;
  name: string;
  accountType: string;
  entities: Record<string, number>;
  eliminations: number;
  consolidated: number;
};

const naturalSign = (type: string) => (type === 'asset' || type === 'expense' ? 1 : -1);

/**
 * The organization's legal-entity view of Finance: currencies and rates (organization-wide),
 * entity profiles and the consolidation tree, period-end FX revaluation, paired intercompany
 * postings and consolidated statements with eliminations and translation.
 */
export class GlobalFinanceService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
  ) {}

  private audit(tx: SqlExecutor, scope: FinanceScope, entity: string, entityId: string | null, action: string, data: Record<string, unknown> = {}, ref: string | null = null) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity, entityId, entityRef: ref, action, data });
  }

  private requireLevel(scope: FinanceScope, level: number, message: string) {
    if (!scope.privileged && scope.level < level) throw new AuthorizationError('FIN_FORBIDDEN', message);
  }

  // ---- currencies & rates

  async currencies(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.currencies);
      const base = scope.settings.baseCurrency;
      const used = await tx.query<{ currency: string }>(
        `SELECT DISTINCT c AS currency FROM (
           SELECT from_currency AS c FROM fin_exchange_rates WHERE organization_id = $1
           UNION SELECT to_currency FROM fin_exchange_rates WHERE organization_id = $1
           UNION SELECT upper(currency) FROM fin_accounts WHERE workspace_id = $2 AND currency IS NOT NULL
           UNION SELECT txn_currency FROM fin_journal_entries WHERE workspace_id = $2 AND txn_currency IS NOT NULL
           UNION SELECT s.base_currency FROM fin_settings s WHERE s.organization_id = $1
         ) x WHERE c IS NOT NULL AND c <> $3 ORDER BY 1`,
        [scope.organizationId, workspaceId, base],
      );
      const today = todayIso();
      const items = [];
      for (const { currency } of used) {
        const spot = await rateFor(tx, scope.organizationId, currency, base, today, 'spot');
        const average = await rateFor(tx, scope.organizationId, currency, base, today, 'average');
        const [exposure] = await tx.query<{ accounts: number; txnBalance: number; baseBalance: number }>(
          `SELECT count(DISTINCT a.id)::int AS accounts,
                  coalesce(sum(coalesce(l.txn_debit, 0) - coalesce(l.txn_credit, 0)), 0)::float AS "txnBalance",
                  coalesce(sum(l.debit - l.credit), 0)::float AS "baseBalance"
             FROM fin_accounts a
             LEFT JOIN fin_journal_lines l ON l.account_id = a.id
              AND EXISTS (SELECT 1 FROM fin_journal_entries e WHERE e.id = l.entry_id AND e.status <> 'draft')
            WHERE a.workspace_id = $1 AND upper(a.currency) = $2`,
          [workspaceId, currency],
        );
        const ageDays = spot ? Math.round((Date.parse(today) - Date.parse(spot.rateDate)) / 86_400_000) : null;
        items.push({
          currency,
          spot: spot ? { rate: spot.rate, rateDate: spot.rateDate, inverse: spot.inverse, ageDays } : null,
          average: average && average.rateType === 'average' ? { rate: average.rate, rateDate: average.rateDate } : null,
          stale: ageDays === null || ageDays > 7,
          accounts: exposure?.accounts ?? 0,
          txnBalance: money(exposure?.txnBalance ?? 0),
          baseBalance: money(exposure?.baseBalance ?? 0),
          unrealized: spot && exposure?.accounts ? money((exposure.txnBalance ?? 0) * spot.rate - (exposure.baseBalance ?? 0)) : 0,
        });
      }
      return { baseCurrency: base, items };
    });
  }

  async rates(actor: Actor, workspaceId: string, query: z.infer<typeof ratesQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.currencies);
      const p = new Params([scope.organizationId]);
      const where = ['r.organization_id = $1'];
      if (query.currency) {
        const c = p.add(query.currency);
        where.push(`(r.from_currency = ${c} OR r.to_currency = ${c})`);
      }
      if (query.rateType) where.push(`r.rate_type = ${p.add(query.rateType)}`);
      if (query.from) where.push(`r.rate_date >= ${p.add(query.from)}`);
      if (query.to) where.push(`r.rate_date <= ${p.add(query.to)}`);
      const items = await tx.query(
        `SELECT r.id, r.from_currency AS "fromCurrency", r.to_currency AS "toCurrency", r.rate_type AS "rateType",
                r.rate_date::text AS "rateDate", r.rate::float AS rate, r.source, r.updated_at AS "updatedAt",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
           FROM fin_exchange_rates r LEFT JOIN core_users u ON u.id = r.created_by
          WHERE ${where.join(' AND ')}
          ORDER BY r.rate_date DESC, r.from_currency, r.to_currency, r.rate_type
          LIMIT ${query.limit ?? 500}`,
        p.values,
      );
      return { baseCurrency: scope.settings.baseCurrency, items };
    });
  }

  async saveRates(actor: Actor, workspaceId: string, rates: z.infer<typeof rateBody>[]) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.currencies);
      const seen = new Set<string>();
      let created = 0;
      let updated = 0;
      for (const r of rates) {
        const key = `${r.fromCurrency}:${r.toCurrency}:${r.rateType}:${r.rateDate}`;
        if (seen.has(key)) throw new DomainError('FIN_RATE_DUPLICATE', `${r.fromCurrency}→${r.toCurrency} ${r.rateType} on ${r.rateDate} appears twice`);
        seen.add(key);
        const [row] = await tx.query<{ inserted: boolean }>(
          `INSERT INTO fin_exchange_rates (id, organization_id, from_currency, to_currency, rate_type, rate_date, rate, source, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (organization_id, from_currency, to_currency, rate_type, rate_date)
           DO UPDATE SET rate = EXCLUDED.rate, source = EXCLUDED.source, created_by = EXCLUDED.created_by, updated_at = now()
           RETURNING (xmax = 0) AS inserted`,
          [randomUUID(), scope.organizationId, r.fromCurrency, r.toCurrency, r.rateType, r.rateDate, r.rate, r.source ?? null, actor.userId],
        );
        if (row?.inserted) created += 1;
        else updated += 1;
      }
      await this.audit(tx, scope, 'fin_exchange_rate', null, 'saved', { created, updated, pairs: [...new Set(rates.map((r) => `${r.fromCurrency}/${r.toCurrency}`))] });
      return { created, updated };
    });
  }

  async deleteRate(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.currencies);
      const rows = await tx.query<{ pair: string }>(
        `DELETE FROM fin_exchange_rates WHERE id = $1 AND organization_id = $2 RETURNING from_currency || '/' || to_currency || ' ' || rate_date AS pair`,
        [id, scope.organizationId],
      );
      if (!rows[0]) throw new NotFoundError('Exchange rate', id);
      await this.audit(tx, scope, 'fin_exchange_rate', id, 'deleted', {}, rows[0].pair);
      return { id };
    });
  }

  async convert(actor: Actor, workspaceId: string, query: z.infer<typeof convertQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      const date = query.date ?? todayIso();
      const rate = await requireRate(tx, scope.organizationId, query.from, query.to, date, query.rateType as RateType);
      return { from: query.from, to: query.to, date, ...rate, amount: query.amount, converted: money(query.amount * rate.rate) };
    });
  }

  // ---- entities

  private async entityRows(tx: SqlExecutor, actor: Actor, organizationId: string): Promise<EntityRow[]> {
    return tx.query<EntityRow>(
      `SELECT w.id AS "workspaceId", w.name, p.legal_name AS "legalName", p.short_code AS "shortCode", p.tax_id AS "taxId",
              p.registration_no AS "registrationNo", p.country, p.address, p.parent_workspace_id AS "parentWorkspaceId",
              coalesce(p.ownership_pct, 100)::float AS "ownershipPct", coalesce(p.consolidation_method, 'full') AS "consolidationMethod",
              s.base_currency AS "baseCurrency", s.workspace_id IS NOT NULL AS "financeEnabled",
              ($3::boolean OR EXISTS (SELECT 1 FROM core_members m WHERE m.workspace_id = w.id AND m.user_id = $2 AND m.deleted_at IS NULL)) AS accessible
         FROM core_workspaces w
         LEFT JOIN fin_entity_profiles p ON p.workspace_id = w.id
         LEFT JOIN fin_settings s ON s.workspace_id = w.id
        WHERE w.organization_id = $1 AND w.deleted_at IS NULL
        ORDER BY w.name`,
      [organizationId, actor.userId, actor.isSuper || actor.isOrgAdmin],
    );
  }

  /** Every entity of the organization (names and legal profile only), with the consolidation tree. */
  async entities(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.entities);
      const rows = await this.entityRows(tx, actor, scope.organizationId);
      const ids = new Set(rows.map((r) => r.workspaceId));
      const items = rows.map((r) => ({
        ...r,
        parentWorkspaceId: r.parentWorkspaceId && ids.has(r.parentWorkspaceId) ? r.parentWorkspaceId : null,
        isCurrent: r.workspaceId === workspaceId,
        children: rows.filter((c) => c.parentWorkspaceId === r.workspaceId).length,
      }));
      return { currentWorkspaceId: workspaceId, baseCurrency: scope.settings.baseCurrency, items };
    });
  }

  async updateEntity(actor: Actor, workspaceId: string, body: z.infer<typeof entityPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.entities);
      const rows = await this.entityRows(tx, actor, scope.organizationId);
      if (body.parentWorkspaceId !== undefined && body.parentWorkspaceId !== null) {
        if (body.parentWorkspaceId === workspaceId) throw new DomainError('FIN_PARENT_SELF', 'An entity cannot be its own parent');
        if (!rows.some((r) => r.workspaceId === body.parentWorkspaceId)) throw new DomainError('FIN_PARENT_UNKNOWN', 'The parent must be an entity of this organization');
        const parentOf = new Map(rows.map((r) => [r.workspaceId, r.parentWorkspaceId]));
        parentOf.set(workspaceId, body.parentWorkspaceId);
        let cursor: string | null | undefined = body.parentWorkspaceId;
        for (let depth = 0; cursor && depth <= rows.length; depth += 1) {
          if (cursor === workspaceId) throw new DomainError('FIN_PARENT_CYCLE', 'That parent sits below this entity in the group tree');
          cursor = parentOf.get(cursor) ?? null;
        }
      }
      if (body.shortCode) {
        const taken = await tx.query(
          `SELECT 1 FROM fin_entity_profiles WHERE organization_id = $1 AND lower(short_code) = lower($2) AND workspace_id <> $3`,
          [scope.organizationId, body.shortCode, workspaceId],
        );
        if (taken.length) throw new ConflictError('FIN_ENTITY_CODE_TAKEN', `Entity code ${body.shortCode} is already used`);
      }
      const has = (k: keyof typeof body) => body[k] !== undefined;
      await tx.query(
        `INSERT INTO fin_entity_profiles (workspace_id, organization_id, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id) DO NOTHING`,
        [workspaceId, scope.organizationId, actor.userId],
      );
      await tx.query(
        `UPDATE fin_entity_profiles SET
           legal_name = CASE WHEN $2::boolean THEN $3 ELSE legal_name END,
           short_code = CASE WHEN $4::boolean THEN $5 ELSE short_code END,
           tax_id = CASE WHEN $6::boolean THEN $7 ELSE tax_id END,
           registration_no = CASE WHEN $8::boolean THEN $9 ELSE registration_no END,
           country = CASE WHEN $10::boolean THEN $11 ELSE country END,
           address = CASE WHEN $12::boolean THEN $13 ELSE address END,
           parent_workspace_id = CASE WHEN $14::boolean THEN $15::uuid ELSE parent_workspace_id END,
           ownership_pct = coalesce($16, ownership_pct),
           consolidation_method = coalesce($17, consolidation_method),
           updated_by = $18, updated_at = now()
         WHERE workspace_id = $1`,
        [
          workspaceId,
          has('legalName'), body.legalName || null, has('shortCode'), body.shortCode || null, has('taxId'), body.taxId || null,
          has('registrationNo'), body.registrationNo || null, has('country'), body.country || null, has('address'), body.address || null,
          has('parentWorkspaceId'), body.parentWorkspaceId ?? null, body.ownershipPct ?? null, body.consolidationMethod ?? null, actor.userId,
        ],
      );
      await this.audit(tx, scope, 'fin_entity', workspaceId, 'updated', body);
      return { workspaceId };
    });
  }

  // ---- revaluation

  private async exposure(tx: SqlExecutor, scope: FinanceScope, asOf: string) {
    const base = scope.settings.baseCurrency;
    const accounts = await tx.query<{ accountId: string; code: string; name: string; accountType: string; currency: string; txnNet: number; baseNet: number }>(
      `SELECT a.id AS "accountId", a.code, a.name, a.account_type AS "accountType", upper(a.currency) AS currency,
              coalesce(sum(coalesce(l.txn_debit, 0) - coalesce(l.txn_credit, 0)), 0)::float AS "txnNet",
              coalesce(sum(l.debit - l.credit), 0)::float AS "baseNet"
         FROM fin_accounts a
         LEFT JOIN fin_journal_lines l ON l.account_id = a.id
          AND EXISTS (SELECT 1 FROM fin_journal_entries e WHERE e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $2)
        WHERE a.workspace_id = $1 AND a.currency IS NOT NULL AND upper(a.currency) <> $3
          AND a.account_type IN ('asset','liability')
        GROUP BY a.id ORDER BY a.code`,
      [scope.workspaceId, asOf, base],
    );
    const lines = [];
    for (const a of accounts) {
      const rate = await rateFor(tx, scope.organizationId, a.currency, base, asOf, 'spot');
      const revalued = rate ? money(a.txnNet * rate.rate) : null;
      lines.push({
        ...a,
        txnNet: money(a.txnNet),
        baseNet: money(a.baseNet),
        rate: rate?.rate ?? null,
        rateDate: rate?.rateDate ?? null,
        revalued,
        adjustment: revalued === null ? null : money(revalued - a.baseNet),
      });
    }
    const missing = [...new Set(lines.filter((l) => l.rate === null).map((l) => l.currency))];
    const total = money(lines.reduce((s, l) => s + (l.adjustment ?? 0), 0));
    return { asOf, baseCurrency: base, lines, missingRates: missing, total };
  }

  async revaluationPreview(actor: Actor, workspaceId: string, query: z.infer<typeof revaluationQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.currencies);
      const asOf = query.asOf ?? todayIso();
      const preview = await this.exposure(tx, scope, asOf);
      const history = await tx.query(
        `SELECT r.id, r.as_of::text AS "asOf", r.status, r.total::float AS total, r.entry_id AS "entryId", r.reversal_entry_id AS "reversalEntryId",
                e.number AS "entryNumber", rv.number AS "reversalNumber", r.created_at AS "createdAt",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
           FROM fin_revaluations r
           LEFT JOIN fin_journal_entries e ON e.id = r.entry_id
           LEFT JOIN fin_journal_entries rv ON rv.id = r.reversal_entry_id
           LEFT JOIN core_users u ON u.id = r.created_by
          WHERE r.workspace_id = $1 ORDER BY r.as_of DESC LIMIT 50`,
        [workspaceId],
      );
      const already = history.some((h) => (h as { asOf: string; status: string }).asOf === asOf && (h as { status: string }).status === 'posted');
      return { ...preview, alreadyPosted: already, history };
    });
  }

  /**
   * Posts the unrealized gain/loss on foreign-currency balances at the spot rate for `asOf`
   * against the FX gain/loss account, and auto-reverses it the next day so each revaluation
   * starts from the historical-rate balances.
   */
  async revalue(actor: Actor, workspaceId: string, body: z.infer<typeof revaluationBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.currencies);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-reval:' || $1))`, [workspaceId]);
      assertOpenPeriod(body.asOf, scope.settings.lockDate);
      const reverseOn = addDaysIso(body.asOf, 1);
      assertOpenPeriod(reverseOn, scope.settings.lockDate);
      const existing = await tx.query(`SELECT 1 FROM fin_revaluations WHERE workspace_id = $1 AND as_of = $2 AND status = 'posted'`, [workspaceId, body.asOf]);
      if (existing.length) throw new ConflictError('FIN_REVALUED', `Balances were already revalued as of ${body.asOf}`);
      const preview = await this.exposure(tx, scope, body.asOf);
      if (preview.missingRates.length) {
        throw new DomainError('FIN_RATE_MISSING', `Add spot rates for ${preview.missingRates.join(', ')} on or before ${body.asOf}`, { currencies: preview.missingRates });
      }
      const moving = preview.lines.filter((l) => (l.adjustment ?? 0) !== 0);
      if (!moving.length) throw new DomainError('FIN_NOTHING_TO_REVALUE', 'Foreign-currency balances already match the spot rates');
      const fx = await this.systemAccount(tx, workspaceId, 'fx_gain_loss');
      const lines: JournalLineInput[] = moving.map((l) => {
        const adj = l.adjustment ?? 0;
        return { accountId: l.accountId, debit: adj > 0 ? adj : 0, credit: adj < 0 ? -adj : 0, description: `${l.currency} ${l.txnNet} @ ${l.rate}` };
      });
      const net = money(moving.reduce((s, l) => s + (l.adjustment ?? 0), 0));
      if (net !== 0) lines.push({ accountId: fx, debit: net < 0 ? -net : 0, credit: net > 0 ? net : 0, description: net > 0 ? 'Unrealized FX gain' : 'Unrealized FX loss' });
      const id = randomUUID();
      const entry = await createJournal(tx, {
        organizationId: scope.organizationId,
        workspaceId,
        entryDate: body.asOf,
        memo: body.memo?.trim() || `FX revaluation as of ${body.asOf}`,
        currency: scope.settings.baseCurrency,
        lines,
        status: 'posted',
        userId: actor.userId,
        sourceType: SOURCE_TYPES.revaluation,
        sourceId: id,
        sourceRef: `FX ${body.asOf}`,
        baseOnlyAdjustment: true,
      });
      const reversal = await reverseJournal(tx, workspaceId, entry.id, reverseOn, actor.userId, `Auto-reversal of FX revaluation ${body.asOf}`);
      await tx.query(
        `INSERT INTO fin_revaluations (id, organization_id, workspace_id, as_of, status, total, lines, entry_id, reversal_entry_id, created_by)
         VALUES ($1,$2,$3,$4,'posted',$5,$6,$7,$8,$9)`,
        [id, scope.organizationId, workspaceId, body.asOf, net, JSON.stringify(moving), entry.id, reversal.id, actor.userId],
      );
      await this.audit(tx, scope, 'fin_revaluation', id, 'posted', { asOf: body.asOf, total: net, accounts: moving.length }, entry.number);
      return { id, entryId: entry.id, entryNumber: entry.number, reversalEntryId: reversal.id, total: net };
    });
  }

  private systemAccount(tx: SqlExecutor, workspaceId: string, key: SystemKey): Promise<string> {
    return ensureSystemAccount(tx, workspaceId, key);
  }

  // ---- intercompany

  async intercompany(actor: Actor, workspaceId: string, query: z.infer<typeof intercompanyQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.intercompany);
      const p = new Params([workspaceId, scope.organizationId]);
      const where = ['i.organization_id = $2'];
      if (query.direction === 'outgoing') where.push('i.from_workspace_id = $1');
      else if (query.direction === 'incoming') where.push('i.to_workspace_id = $1');
      else where.push('(i.from_workspace_id = $1 OR i.to_workspace_id = $1)');
      if (query.status) where.push(`i.status = ${p.add(query.status)}`);
      if (query.counterpartyId) {
        const c = p.add(query.counterpartyId);
        where.push(`(i.from_workspace_id = ${c} OR i.to_workspace_id = ${c})`);
      }
      const items = await tx.query(
        `SELECT i.id, i.number, i.txn_date::text AS "txnDate", i.currency, i.amount::float AS amount, i.memo, i.status,
                i.from_workspace_id AS "fromWorkspaceId", fw.name AS "fromName", i.to_workspace_id AS "toWorkspaceId", tw.name AS "toName",
                CASE WHEN i.from_workspace_id = $1 THEN 'outgoing' ELSE 'incoming' END AS direction,
                fa.code || ' ' || fa.name AS "fromAccount", ta.code || ' ' || ta.name AS "toAccount",
                CASE WHEN i.from_workspace_id = $1 THEN i.from_entry_id ELSE i.to_entry_id END AS "entryId",
                CASE WHEN i.from_workspace_id = $1 THEN fe.number ELSE te.number END AS "entryNumber",
                i.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
           FROM fin_intercompany i
           JOIN core_workspaces fw ON fw.id = i.from_workspace_id
           JOIN core_workspaces tw ON tw.id = i.to_workspace_id
           JOIN fin_accounts fa ON fa.id = i.from_account_id
           JOIN fin_accounts ta ON ta.id = i.to_account_id
           LEFT JOIN fin_journal_entries fe ON fe.id = i.from_entry_id
           LEFT JOIN fin_journal_entries te ON te.id = i.to_entry_id
           LEFT JOIN core_users u ON u.id = i.created_by
          WHERE ${where.join(' AND ')}
          ORDER BY i.txn_date DESC, i.created_at DESC LIMIT 500`,
        p.values,
      );
      const balances = await this.icBalances(tx, workspaceId);
      return { baseCurrency: scope.settings.baseCurrency, items, balances };
    });
  }

  /** Open intercompany position against each counterparty, from this entity's ledger. */
  private async icBalances(tx: SqlExecutor, workspaceId: string) {
    return tx.query<{ counterpartyId: string; counterpartyName: string; receivable: number; payable: number; net: number }>(
      `SELECT l.counterparty_workspace_id AS "counterpartyId", w.name AS "counterpartyName",
              coalesce(sum(l.debit - l.credit) FILTER (WHERE a.system_key = 'ic_receivable'), 0)::float AS receivable,
              coalesce(sum(l.credit - l.debit) FILTER (WHERE a.system_key = 'ic_payable'), 0)::float AS payable,
              (coalesce(sum(l.debit - l.credit) FILTER (WHERE a.system_key = 'ic_receivable'), 0)
               - coalesce(sum(l.credit - l.debit) FILTER (WHERE a.system_key = 'ic_payable'), 0))::float AS net
         FROM fin_journal_lines l
         JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
         JOIN fin_accounts a ON a.id = l.account_id
         JOIN core_workspaces w ON w.id = l.counterparty_workspace_id
        WHERE l.workspace_id = $1 AND l.counterparty_workspace_id IS NOT NULL AND a.system_key IN ('ic_receivable','ic_payable')
        GROUP BY l.counterparty_workspace_id, w.name ORDER BY w.name`,
      [workspaceId],
    );
  }

  /** The actor needs posting rights in the counterparty entity as well; membership alone is not enough. */
  private async counterpartyScope(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<FinanceScope> {
    let scope: FinanceScope;
    try {
      scope = await this.access.scope(tx, actor, workspaceId, F.intercompany);
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new AuthorizationError('FIN_IC_COUNTERPARTY_FORBIDDEN', 'You need access to the counterparty entity to post intercompany entries');
      }
      throw error;
    }
    this.requireLevel(scope, AccessLevel.UPDATE, 'You need edit access to intercompany in the counterparty entity');
    return scope;
  }

  /**
   * Posts both halves of an intercompany transaction in one database transaction:
   * the sender books Dr intercompany receivable / Cr its account, the receiver books
   * Dr its account / Cr intercompany payable. All four lines carry the counterparty.
   */
  async createIntercompany(actor: Actor, workspaceId: string, body: z.infer<typeof intercompanyBody>) {
    return this.sql.run(async (tx) => {
      const from = await this.access.scope(tx, actor, workspaceId, F.intercompany);
      if (body.toWorkspaceId === workspaceId) throw new DomainError('FIN_COUNTERPARTY_SELF', 'Pick another entity as the counterparty');
      const to = await this.counterpartyScope(tx, actor, body.toWorkspaceId);
      if (to.organizationId !== from.organizationId) throw new NotFoundError('Workspace', body.toWorkspaceId);
      assertOpenPeriod(body.txnDate, from.settings.lockDate);
      assertOpenPeriod(body.txnDate, to.settings.lockDate);
      await assertAccounts(tx, workspaceId, [{ accountId: body.fromAccountId, debit: 0, credit: 0 }]);
      await assertAccounts(tx, body.toWorkspaceId, [{ accountId: body.toAccountId, debit: 0, credit: 0 }]);
      const currency = body.currency ?? from.settings.baseCurrency;
      const amount = money(body.amount);
      const id = randomUUID();
      const number = await nextNumber(tx, from.organizationId, 'fin_intercompany', IC_PREFIX);

      const half = async (scope: FinanceScope, counterparty: string, lines: JournalLineInput[], side: string) => {
        const base = scope.settings.baseCurrency;
        let converted: JournalLineInput[] = lines.map((l) => ({ ...l, counterpartyWorkspaceId: counterparty }));
        let rate: number | null = null;
        if (currency !== base) {
          rate = (await requireRate(tx, scope.organizationId, currency, base, body.txnDate)).rate;
          converted = convertLines(converted, rate);
        }
        return createJournal(tx, {
          organizationId: scope.organizationId,
          workspaceId: scope.workspaceId,
          entryDate: body.txnDate,
          memo: body.memo?.trim() || `Intercompany ${number} (${side})`,
          currency: base,
          lines: converted,
          status: 'posted',
          userId: actor.userId,
          sourceType: SOURCE_TYPES.intercompany,
          sourceId: id,
          sourceRef: number,
          txnCurrency: rate === null ? null : currency,
          exchangeRate: rate,
        });
      };

      const receivable = await this.systemAccount(tx, workspaceId, 'ic_receivable');
      const payable = await this.systemAccount(tx, body.toWorkspaceId, 'ic_payable');
      const memo = body.memo?.trim() || null;
      const fromEntry = await half(from, body.toWorkspaceId, [
        { accountId: receivable, debit: amount, credit: 0, description: memo },
        { accountId: body.fromAccountId, debit: 0, credit: amount, description: memo },
      ], 'sender');
      const toEntry = await half(to, workspaceId, [
        { accountId: body.toAccountId, debit: amount, credit: 0, description: memo },
        { accountId: payable, debit: 0, credit: amount, description: memo },
      ], 'receiver');
      await tx.query(
        `INSERT INTO fin_intercompany (id, organization_id, number, from_workspace_id, to_workspace_id, txn_date, currency, amount, memo,
                                       from_account_id, to_account_id, status, from_entry_id, to_entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'posted',$12,$13,$14)`,
        [id, from.organizationId, number, workspaceId, body.toWorkspaceId, body.txnDate, currency, amount, memo,
          body.fromAccountId, body.toAccountId, fromEntry.id, toEntry.id, actor.userId],
      );
      await this.audit(tx, from, 'fin_intercompany', id, 'posted', { to: body.toWorkspaceId, amount, currency }, number);
      await audit(tx, {
        organizationId: to.organizationId, workspaceId: body.toWorkspaceId, actor: to.auditActor,
        entity: 'fin_intercompany', entityId: id, entityRef: number, action: 'received', data: { from: workspaceId, amount, currency },
      });
      return { id, number, fromEntryId: fromEntry.id, toEntryId: toEntry.id };
    });
  }

  async reverseIntercompany(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof intercompanyReverseBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.intercompany);
      const rows = await tx.query<{ number: string; status: string; fromWs: string; toWs: string; fromEntry: string; toEntry: string }>(
        `SELECT number, status, from_workspace_id AS "fromWs", to_workspace_id AS "toWs", from_entry_id AS "fromEntry", to_entry_id AS "toEntry"
           FROM fin_intercompany WHERE id = $1 AND organization_id = $2 AND (from_workspace_id = $3 OR to_workspace_id = $3) FOR UPDATE`,
        [id, scope.organizationId, workspaceId],
      );
      const ic = rows[0];
      if (!ic) throw new NotFoundError('Intercompany transaction', id);
      if (ic.status !== 'posted') throw new DomainError('FIN_IC_REVERSED', 'This intercompany transaction is already reversed');
      const other = await this.counterpartyScope(tx, actor, ic.fromWs === workspaceId ? ic.toWs : ic.fromWs);
      const date = body.entryDate ?? todayIso();
      assertOpenPeriod(date, scope.settings.lockDate);
      assertOpenPeriod(date, other.settings.lockDate);
      const memo = `Reversal of intercompany ${ic.number}: ${body.reason}`;
      await reverseJournal(tx, ic.fromWs, ic.fromEntry, date, actor.userId, memo);
      await reverseJournal(tx, ic.toWs, ic.toEntry, date, actor.userId, memo);
      await tx.query(`UPDATE fin_intercompany SET status = 'reversed', reversed_by = $2, reversed_at = now() WHERE id = $1`, [id, actor.userId]);
      await this.audit(tx, scope, 'fin_intercompany', id, 'reversed', { reason: body.reason }, ic.number);
      await audit(tx, {
        organizationId: other.organizationId, workspaceId: other.workspaceId, actor: other.auditActor,
        entity: 'fin_intercompany', entityId: id, entityRef: ic.number, action: 'reversed', data: { reason: body.reason },
      });
      return { id };
    });
  }

  // ---- consolidation

  /**
   * Consolidated statements for the current entity and every subsidiary below it that is set to full
   * consolidation. Accounts are aligned by code; each entity is translated into the parent's base
   * currency (P&L at the average rate, balance sheet at the closing rate, retained earnings at the
   * average rate with the difference shown as a translation adjustment). Lines tagged with an
   * in-group counterparty are eliminated; minority shares are reported as non-controlling interest.
   */
  async consolidation(actor: Actor, workspaceId: string, query: z.infer<typeof consolidationQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.consolidation);
      const presentation = scope.settings.baseCurrency;
      const all = await this.entityRows(tx, actor, scope.organizationId);
      const byId = new Map(all.map((r) => [r.workspaceId, r]));
      const root = byId.get(workspaceId);
      if (!root) throw new NotFoundError('Workspace', workspaceId);

      const excluded: { workspaceId: string; name: string; reason: string }[] = [];
      const members: EntityRow[] = [root];
      const queue = [workspaceId];
      while (queue.length) {
        const parent = queue.shift() as string;
        for (const child of all.filter((r) => r.parentWorkspaceId === parent)) {
          if (child.consolidationMethod !== 'full') {
            excluded.push({ workspaceId: child.workspaceId, name: child.name, reason: child.consolidationMethod === 'equity' ? 'equity_method' : 'not_consolidated' });
            continue;
          }
          if (!child.accessible) {
            excluded.push({ workspaceId: child.workspaceId, name: child.name, reason: 'no_access' });
            continue;
          }
          if (!child.financeEnabled) {
            excluded.push({ workspaceId: child.workspaceId, name: child.name, reason: 'finance_not_set_up' });
            continue;
          }
          members.push(child);
          queue.push(child.workspaceId);
        }
      }
      const group = members.map((m) => m.workspaceId);

      const statement = query.statement;
      const asOf = query.asOf ?? query.to ?? todayIso();
      const to = query.to ?? asOf;
      const from = query.from ?? `${to.slice(0, 4)}-01-01`;
      if (statement === 'pl' && from > to) throw new DomainError('FIN_RANGE', 'The start date is after the end date');

      const warnings: string[] = [];
      const entities = [];
      const rowsByCode = new Map<string, ConsolidatedRow>();
      let eliminationDifference = 0;
      let nciIncome = 0;
      let nciEquity = 0;

      for (const m of members) {
        const base = (m.baseCurrency ?? presentation).toUpperCase();
        const closing = await rateFor(tx, scope.organizationId, base, presentation, asOf, 'spot');
        const average = await rateFor(tx, scope.organizationId, base, presentation, statement === 'pl' ? to : asOf, 'average');
        if (!closing || !average) {
          excluded.push({ workspaceId: m.workspaceId, name: m.name, reason: 'missing_rate' });
          warnings.push(`No ${base}→${presentation} rate for ${m.name}; it was left out`);
          continue;
        }
        const balances = await this.balances(tx, m.workspaceId, group, statement === 'pl' ? { from, to } : { to: asOf });
        const isPl = (t: string) => t === 'revenue' || t === 'expense';
        const translateAt = (t: string) => (statement === 'pl' || isPl(t) ? average.rate : closing.rate);
        let earningsLocal = 0;
        let netAssetsLocal = 0;
        let elimNet = 0;

        for (const b of balances) {
          if (statement === 'pl' && !isPl(b.accountType)) continue;
          if (statement === 'bs' && isPl(b.accountType)) {
            earningsLocal += -b.net;
            continue;
          }
          const rate = translateAt(b.accountType);
          const sign = statement === 'tb' ? 1 : naturalSign(b.accountType);
          const amount = money(sign * b.net * rate);
          const elim = money(-sign * b.ic * rate);
          elimNet += -b.ic * rate;
          if (b.accountType === 'asset') netAssetsLocal += b.net;
          if (b.accountType === 'liability') netAssetsLocal += b.net;
          if (statement !== 'bs' && isPl(b.accountType)) earningsLocal += -b.net;
          let row = rowsByCode.get(b.code);
          if (!row) {
            row = { code: b.code, name: b.name, accountType: b.accountType, entities: {}, eliminations: 0, consolidated: 0 };
            rowsByCode.set(b.code, row);
          } else if (row.accountType !== b.accountType) {
            warnings.push(`Account ${b.code} is ${row.accountType} in one entity and ${b.accountType} in ${m.name}`);
          }
          row.entities[m.workspaceId] = money((row.entities[m.workspaceId] ?? 0) + amount);
          row.eliminations = money(row.eliminations + elim);
          row.consolidated = money(row.consolidated + amount + elim);
        }

        if (statement === 'bs') {
          const earnings = money(earningsLocal * average.rate);
          const code = '__earnings';
          const row = rowsByCode.get(code) ?? { code, name: 'Retained earnings (computed)', accountType: 'equity', entities: {}, eliminations: 0, consolidated: 0 };
          row.entities[m.workspaceId] = money((row.entities[m.workspaceId] ?? 0) + earnings);
          row.consolidated = money(row.consolidated + earnings);
          rowsByCode.set(code, row);
          if (m.workspaceId !== workspaceId) nciEquity += ((100 - m.ownershipPct) / 100) * netAssetsLocal * closing.rate;
        } else {
          eliminationDifference += elimNet;
        }
        if (m.workspaceId !== workspaceId) nciIncome += ((100 - m.ownershipPct) / 100) * earningsLocal * average.rate;

        entities.push({
          workspaceId: m.workspaceId,
          name: m.name,
          shortCode: m.shortCode,
          baseCurrency: base,
          ownershipPct: m.ownershipPct,
          closingRate: closing.rate,
          averageRate: average.rate,
          isRoot: m.workspaceId === workspaceId,
        });
      }

      const rows = [...rowsByCode.values()].sort((a, b) => a.code.localeCompare(b.code));
      const sum = (types: string[]) => money(rows.filter((r) => types.includes(r.accountType)).reduce((s, r) => s + r.consolidated, 0));
      let summary: Record<string, number>;
      if (statement === 'pl') {
        const revenue = sum(['revenue']);
        const expenses = sum(['expense']);
        const netIncome = money(revenue - expenses);
        summary = { revenue, expenses, netIncome, nonControllingInterest: money(nciIncome), attributableToParent: money(netIncome - nciIncome), eliminationDifference: money(eliminationDifference) };
      } else if (statement === 'bs') {
        const assets = sum(['asset']);
        const liabilities = sum(['liability']);
        const equity = sum(['equity']);
        const cta = money(assets - liabilities - equity);
        summary = {
          assets,
          liabilities,
          equity,
          translationAdjustment: cta,
          nonControllingInterest: money(nciEquity),
          equityAttributableToParent: money(equity + cta - nciEquity),
        };
      } else {
        const residual = money(rows.reduce((s, r) => s + r.consolidated, 0));
        if (residual !== 0) {
          rows.push({ code: '__translation', name: 'Translation and elimination difference', accountType: 'equity', entities: {}, eliminations: 0, consolidated: -residual });
        }
        const debit = money(rows.reduce((s, r) => s + Math.max(r.consolidated, 0), 0));
        const credit = money(rows.reduce((s, r) => s + Math.max(-r.consolidated, 0), 0));
        summary = { debit, credit, difference: money(debit - credit) };
      }

      return {
        statement,
        presentationCurrency: presentation,
        from: statement === 'pl' ? from : null,
        to: statement === 'pl' ? to : asOf,
        entities,
        excluded,
        rows,
        summary,
        warnings: [...new Set(warnings)],
      };
    });
  }

  private async balances(tx: SqlExecutor, workspaceId: string, group: string[], range: { from?: string; to: string }): Promise<Balance[]> {
    const rows = await tx.query<Balance>(
      `SELECT a.code, min(a.name) AS name, min(a.account_type) AS "accountType",
              coalesce(sum(l.debit - l.credit), 0)::float AS net,
              coalesce(sum(l.debit - l.credit) FILTER (WHERE l.counterparty_workspace_id = ANY($4::uuid[])), 0)::float AS ic
         FROM fin_journal_lines l
         JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
         JOIN fin_accounts a ON a.id = l.account_id
        WHERE l.workspace_id = $1 AND ($2::date IS NULL OR e.entry_date >= $2) AND e.entry_date <= $3
        GROUP BY a.code HAVING sum(l.debit) <> 0 OR sum(l.credit) <> 0
        ORDER BY a.code`,
      [workspaceId, range.from ?? null, range.to, group],
    );
    return rows;
  }
}
