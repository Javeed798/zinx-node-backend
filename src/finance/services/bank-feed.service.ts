import { createHash, randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { addDaysIso, audit, money, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { FINANCE_SLUGS as F } from '../common.js';
import { parseFeedCsv, parseOfx, type FeedTxn } from '../ofx.js';
import type { BankingService } from './banking.service.js';

export const feedConnectBody = z.object({
  bankAccountId: z.string().uuid(),
  provider: z.enum(['sandbox', 'ofx', 'plaid']).default('sandbox'),
  institutionName: z.string().trim().max(120).nullable().optional(),
  accessToken: z.string().trim().max(400).nullable().optional(),
  autoSync: z.boolean().default(true),
});

export const feedPatchBody = z.object({
  autoSync: z.boolean().optional(),
  status: z.enum(['active', 'paused']).optional(),
  institutionName: z.string().trim().max(120).nullable().optional(),
});

type FeedRow = {
  id: string;
  bankAccountId: string;
  provider: string;
  institutionName: string | null;
  status: string;
  autoSync: boolean;
  cursor: string | null;
  accessToken: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  accountName: string;
};

function sandboxTxns(accountId: string, lastSyncedAt: string | null): FeedTxn[] {
  const today = todayIso();
  const seed = createHash('sha256').update(accountId).digest();
  const templates = [
    { desc: 'UPI settlement · storefront', amount: 18450.0, days: 6 },
    { desc: 'NEFT vendor payout', amount: -12600.5, days: 5 },
    { desc: 'Card acquiring fee', amount: -218.4, days: 4 },
    { desc: 'Customer receipt · INV collection', amount: 9320.0, days: 3 },
    { desc: 'Salary transfer batch', amount: -42000.0, days: 2 },
    { desc: 'Interest credit', amount: 86.25, days: 1 },
  ];
  const txns: FeedTxn[] = [];
  if (!lastSyncedAt) {
    for (const [i, t] of templates.entries()) {
      const bump = ((seed[i] ?? 1) % 17) / 100;
      const amount = money(t.amount + (t.amount > 0 ? bump : -bump));
      txns.push({
        externalId: `sbx-${accountId.slice(0, 8)}-${i + 1}`,
        txnDate: addDaysIso(today, -t.days),
        description: t.desc,
        reference: `SBX${1000 + i}`,
        amount,
        pending: false,
      });
    }
  }
  const dayKey = today.replace(/-/g, '');
  txns.push({
    externalId: `sbx-${accountId.slice(0, 8)}-d${dayKey}`,
    txnDate: today,
    description: 'Daily feed · operating account',
    reference: `DAY${dayKey}`,
    amount: money(150 + ((seed[7] ?? 3) % 40)),
    pending: false,
  });
  return txns;
}

async function plaidTxns(accessToken: string, cursor: string | null): Promise<{ txns: FeedTxn[]; cursor: string | null }> {
  const clientId = process.env.PLAID_CLIENT_ID;
  const secret = process.env.PLAID_SECRET;
  if (!clientId || !secret) throw new DomainError('FIN_PLAID_UNAVAILABLE', 'Plaid is not configured on this server');
  const host = process.env.PLAID_ENV === 'production' ? 'https://production.plaid.com' : 'https://sandbox.plaid.com';
  const res = await fetch(`${host}/transactions/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, secret, access_token: accessToken, cursor: cursor ?? undefined, count: 200 }),
  });
  const body = (await res.json()) as {
    added?: { transaction_id: string; date: string; name: string; merchant_name?: string; amount: number; pending?: boolean; payment_meta?: { reference_number?: string } }[];
    next_cursor?: string;
    error_message?: string;
  };
  if (!res.ok) throw new DomainError('FIN_PLAID_SYNC', body.error_message ?? 'Plaid sync failed');
  const txns = (body.added ?? [])
    .filter((t) => t.amount !== 0)
    .map((t) => ({
      externalId: t.transaction_id,
      txnDate: t.date,
      description: (t.merchant_name || t.name || 'Bank transaction').slice(0, 500),
      reference: t.payment_meta?.reference_number ?? null,
      amount: money(-t.amount),
      pending: Boolean(t.pending),
    }));
  return { txns, cursor: body.next_cursor ?? cursor };
}

export class BankFeedService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
    private readonly banking: BankingService,
  ) {}

  private audit(tx: SqlExecutor, scope: FinanceScope, entity: string, entityId: string | null, action: string, data: Record<string, unknown> = {}, ref: string | null = null) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity, entityId, entityRef: ref, action, data });
  }

  async list(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, F.banking);
      const items = await tx.query(
        `SELECT f.id, f.bank_account_id AS "bankAccountId", b.name AS "accountName", b.bank_name AS "bankName", b.account_mask AS "accountMask",
                f.provider, f.institution_name AS "institutionName", f.status, f.auto_sync AS "autoSync",
                f.last_synced_at AS "lastSyncedAt", f.last_error AS "lastError",
                (SELECT count(*)::int FROM fin_bank_feed_txns t WHERE t.feed_id = f.id) AS transactions,
                (SELECT count(*)::int FROM fin_bank_feed_txns t WHERE t.feed_id = f.id AND t.statement_line_id IS NULL) AS pendingPost
           FROM fin_bank_feeds f JOIN fin_bank_accounts b ON b.id = f.bank_account_id
          WHERE f.workspace_id = $1 AND f.status <> 'disconnected'
          ORDER BY b.name`,
        [workspaceId],
      );
      return {
        plaidConfigured: Boolean(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET),
        items,
      };
    });
  }

  async connect(actor: Actor, workspaceId: string, body: z.infer<typeof feedConnectBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const account = await tx.query<{ id: string; name: string; isActive: boolean }>(
        `SELECT id, name, is_active AS "isActive" FROM fin_bank_accounts WHERE id = $1 AND workspace_id = $2`,
        [body.bankAccountId, workspaceId],
      );
      if (!account[0]) throw new NotFoundError('Bank account', body.bankAccountId);
      if (!account[0].isActive) throw new DomainError('FIN_BANK_INACTIVE', 'This bank account is archived');
      const existing = await tx.query<{ id: string }>(
        `SELECT id FROM fin_bank_feeds WHERE bank_account_id = $1 AND status <> 'disconnected'`,
        [body.bankAccountId],
      );
      if (existing[0]) throw new ConflictError('FIN_FEED_EXISTS', 'This bank account already has a feed');
      if (body.provider === 'plaid') {
        if (!process.env.PLAID_CLIENT_ID || !process.env.PLAID_SECRET) {
          throw new DomainError('FIN_PLAID_UNAVAILABLE', 'Plaid is not configured on this server');
        }
        if (!body.accessToken) throw new ValidationError({ accessToken: 'Paste the Plaid access token for this account' });
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_bank_feeds (id, workspace_id, bank_account_id, provider, institution_name, auto_sync, access_token, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, body.bankAccountId, body.provider, body.institutionName ?? account[0].name, body.autoSync, body.accessToken ?? null, actor.userId],
      );
      await this.audit(tx, scope, 'fin_bank_feed', id, 'connected', { provider: body.provider }, account[0].name);
      return { id };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof feedPatchBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const feed = await this.feed(tx, workspaceId, id);
      await tx.query(
        `UPDATE fin_bank_feeds SET auto_sync = coalesce($2, auto_sync), status = coalesce($3, status),
                institution_name = CASE WHEN $4 THEN $5 ELSE institution_name END, updated_at = now()
          WHERE id = $1`,
        [id, body.autoSync ?? null, body.status ?? null, body.institutionName !== undefined, body.institutionName ?? null],
      );
      await this.audit(tx, scope, 'fin_bank_feed', id, 'updated', body, feed.accountName);
      return { id };
    });
  }

  async disconnect(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const feed = await this.feed(tx, workspaceId, id);
      await tx.query(`UPDATE fin_bank_feeds SET status = 'disconnected', auto_sync = false, access_token = NULL, updated_at = now() WHERE id = $1`, [id]);
      await this.audit(tx, scope, 'fin_bank_feed', id, 'disconnected', {}, feed.accountName);
      return { id };
    });
  }

  async importFile(actor: Actor, workspaceId: string, id: string, file: { buffer: Buffer; originalname: string; mimetype: string }) {
    const text = file.buffer.toString('utf8');
    const name = file.originalname.toLowerCase();
    const txns = name.endsWith('.csv') || file.mimetype.includes('csv') ? parseFeedCsv(text) : parseOfx(text).txns;
    if (!txns.length) throw new ValidationError({ file: 'No transactions found in that file' });
    return this.sync(actor, workspaceId, id, txns);
  }

  async sync(actor: Actor, workspaceId: string, id: string, incoming?: FeedTxn[]) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const feed = await this.feed(tx, workspaceId, id);
      await this.audit(tx, scope, 'fin_bank_feed', id, 'sync_requested', {}, feed.accountName);
    });
    return this.syncFeed(workspaceId, id, actor.userId, incoming);
  }

  async tick(): Promise<void> {
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string; userId: string | null }>(
        `SELECT f.id, f.workspace_id AS "workspaceId",
                coalesce(f.created_by, (SELECT m.user_id FROM core_members m WHERE m.workspace_id = f.workspace_id AND m.deleted_at IS NULL AND m.role = 'admin' LIMIT 1)) AS "userId"
           FROM fin_bank_feeds f WHERE f.status = 'active' AND f.auto_sync AND f.provider IN ('sandbox','plaid')
           ORDER BY f.last_synced_at NULLS FIRST LIMIT 50`,
      ),
    );
    for (const row of due) {
      if (!row.userId) continue;
      try {
        await this.syncFeed(row.workspaceId, row.id, row.userId);
      } catch {
        // last_error is stored on the feed
      }
    }
  }

  private async syncFeed(workspaceId: string, id: string, userId: string, incoming?: FeedTxn[]) {
    const pulled = await this.sql.run(async (tx) => {
      const feed = await this.feed(tx, workspaceId, id, true);
      if (feed.status === 'disconnected') throw new DomainError('FIN_FEED_DISCONNECTED', 'This feed is disconnected');
      if (feed.status === 'paused' && !incoming) throw new DomainError('FIN_FEED_PAUSED', 'Resume the feed before syncing');
      let txns = incoming ?? [];
      let cursor = feed.cursor;
      try {
        if (!incoming) {
          if (feed.provider === 'sandbox') txns = sandboxTxns(feed.bankAccountId, feed.lastSyncedAt);
          else if (feed.provider === 'plaid') {
            if (!feed.accessToken) throw new DomainError('FIN_PLAID_TOKEN', 'This Plaid feed has no access token');
            const pulledPlaid = await plaidTxns(feed.accessToken, feed.cursor);
            txns = pulledPlaid.txns;
            cursor = pulledPlaid.cursor;
          }
        }
        const stored = await this.storeTxns(tx, workspaceId, feed, txns);
        await tx.query(
          `UPDATE fin_bank_feeds SET last_synced_at = now(), last_error = NULL, status = 'active', cursor = $2, updated_at = now() WHERE id = $1`,
          [id, cursor],
        );
        return { feed, stored };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await tx.query(`UPDATE fin_bank_feeds SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1`, [id, message.slice(0, 500)]);
        throw error;
      }
    });
    const posted = await this.banking.ingestFeedLines(workspaceId, pulled.feed.bankAccountId, userId, pulled.stored, todayIso());
    return { feedId: id, pulled: pulled.stored.length, ...posted };
  }

  private async storeTxns(tx: SqlExecutor, workspaceId: string, feed: FeedRow, txns: FeedTxn[]) {
    const stored: { feedTxnId: string; txnDate: string; description: string; reference: string | null; amount: number }[] = [];
    for (const txn of txns) {
      if (!txn.amount) continue;
      const id = randomUUID();
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO fin_bank_feed_txns (id, workspace_id, feed_id, bank_account_id, external_id, txn_date, description, reference, amount, pending, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
         ON CONFLICT (feed_id, external_id) DO NOTHING
         RETURNING id`,
        [id, workspaceId, feed.id, feed.bankAccountId, txn.externalId, txn.txnDate, txn.description, txn.reference, money(txn.amount), txn.pending, JSON.stringify(txn)],
      );
      if (inserted[0]) stored.push({ feedTxnId: inserted[0].id, txnDate: txn.txnDate, description: txn.description, reference: txn.reference, amount: money(txn.amount) });
    }
    const pending = await tx.query<{ id: string; txnDate: string; description: string; reference: string | null; amount: number }>(
      `SELECT id, txn_date::text AS "txnDate", description, reference, amount::float AS amount
         FROM fin_bank_feed_txns WHERE feed_id = $1 AND statement_line_id IS NULL AND pending = false
         ORDER BY txn_date, created_at`,
      [feed.id],
    );
    const seen = new Set(stored.map((s) => s.feedTxnId));
    for (const row of pending) {
      if (!seen.has(row.id)) stored.push({ feedTxnId: row.id, txnDate: row.txnDate, description: row.description, reference: row.reference, amount: row.amount });
    }
    return stored;
  }

  private async feed(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<FeedRow> {
    const rows = await tx.query<FeedRow>(
      `SELECT f.id, f.bank_account_id AS "bankAccountId", f.provider, f.institution_name AS "institutionName", f.status,
              f.auto_sync AS "autoSync", f.cursor, f.access_token AS "accessToken", f.last_synced_at AS "lastSyncedAt",
              f.last_error AS "lastError", b.name AS "accountName"
         FROM fin_bank_feeds f JOIN fin_bank_accounts b ON b.id = f.bank_account_id
        WHERE f.id = $1 AND f.workspace_id = $2 ${lock ? 'FOR UPDATE OF f' : ''}`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Bank feed', id);
    return rows[0];
  }
}
