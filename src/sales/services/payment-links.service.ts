import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { AppConfig } from '../../config/app-config.js';
import type { Logger } from '../../common/logger.js';
import { AuthenticationError } from '../../errors/authentication-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { decryptJson, encryptJson } from '../../services/automation-crypto.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { addDaysIso, audit, money, nextNumber, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { applyInvoiceTax } from '../../finance/invoice-tax.js';
import { priceLine, SLS_PREFIXES, SLS_SLUGS as S, slsAudit } from '../common.js';
import {
  checkoutState, type GatewayBases, type GatewayKeys, probeKeys, PROVIDER_LABEL, PROVIDERS, type Provider, RAZORPAY_CURRENCIES,
  startCheckout, verifyRazorpayCheckout, verifyRazorpayWebhook, verifyStripeSignature,
} from '../payments/gateways.js';

const provider = z.enum(PROVIDERS);
export const gatewayBody = z.object({
  provider,
  enabled: z.boolean().default(true),
  keyId: z.string().trim().min(3).max(200),
  /** Left out to keep the stored key while changing the other settings. */
  secret: z.string().trim().min(8).max(500).optional(),
  webhookSecret: z.string().trim().min(8).max(500).nullable().optional(),
  currencies: z.array(z.string().trim().length(3)).max(50).nullable().optional(),
});
export const gatewayParam = z.object({ provider });
export const linkBody = z.object({ invoiceId: z.string().uuid() });
export const checkoutBody = z.object({ provider });
export const confirmBody = z.object({
  provider,
  razorpayOrderId: z.string().trim().max(100).optional(),
  razorpayPaymentId: z.string().trim().max(100).optional(),
  razorpaySignature: z.string().trim().max(200).optional(),
});
export const tokenParam = z.string().uuid();

type GatewayRow = {
  provider: Provider;
  enabled: boolean;
  keyId: string;
  secretEnc: string;
  webhookSecretEnc: string | null;
  webhookToken: string;
  currencies: string[] | null;
};

type LinkRow = {
  id: string;
  organizationId: string;
  workspaceId: string;
  token: string;
  invoiceId: string;
  quoteId: string | null;
  status: 'open' | 'paid' | 'cancelled';
};

type InvoiceRow = {
  id: string;
  number: string;
  status: string;
  amount: number;
  amountPaid: number;
  currency: string;
  companyId: string | null;
  contactId: string | null;
  dueOn: string | null;
  customerName: string | null;
  customerEmail: string | null;
};

type AttemptRow = { id: string; linkId: string; invoiceId: string; provider: Provider; providerRef: string; amount: number; currency: string; status: string };

const LINK = `SELECT id, organization_id AS "organizationId", workspace_id AS "workspaceId", token, invoice_id AS "invoiceId", quote_id AS "quoteId", status
                 FROM sls_payment_links`;

/**
 * Customers pay invoices and accepted quotes online. Staff switch on Stripe or Razorpay with their own keys,
 * share a link (or the quote's page offers to pay), and the customer's payment is recorded against the invoice
 * the moment the provider confirms it — by webhook, or when the customer returns to the page.
 */
export class PaymentLinksService {
  private readonly bases: GatewayBases;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly secretKey: string,
  ) {
    this.bases = { stripe: config.stripeApiBase, razorpay: config.razorpayApiBase };
  }

  // ---- gateway setup

  async gateways(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments, [S.payments, S.invoices]);
      this.access.require(scope, S.payments, AccessLevel.UPDATE, 'Only payment managers can see payment gateway settings');
      const rows = await this.gatewayRows(tx, workspaceId);
      return {
        baseCurrency: scope.settings.baseCurrency.toUpperCase(),
        items: PROVIDERS.map((p) => {
          const g = rows.find((r) => r.provider === p);
          return {
            provider: p,
            label: PROVIDER_LABEL[p],
            configured: !!g,
            enabled: g?.enabled ?? false,
            keyId: g?.keyId ?? null,
            secretSet: !!g,
            webhookSecretSet: !!g?.webhookSecretEnc,
            webhookUrl: g ? this.webhookUrl(p, g.webhookToken) : null,
            currencies: g?.currencies ?? null,
            supportedCurrencies: p === 'razorpay' ? RAZORPAY_CURRENCIES : null,
          };
        }),
      };
    });
  }

  async saveGateway(actor: Actor, workspaceId: string, body: z.infer<typeof gatewayBody>) {
    const existing = await this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments, [S.payments, S.invoices]);
      this.access.require(scope, S.payments, AccessLevel.UPDATE, 'Only payment managers can change payment gateways');
      return (await this.gatewayRows(tx, workspaceId)).find((g) => g.provider === body.provider) ?? null;
    });
    const secret = body.secret ?? (existing ? this.open(existing.secretEnc).secret : null);
    if (!secret) throw new ValidationError({ secret: `Enter the ${PROVIDER_LABEL[body.provider]} secret key` });
    if (body.provider === 'stripe' && !/^(sk|rk)_(test|live)_/.test(secret)) throw new ValidationError({ secret: 'A Stripe secret key starts with sk_ or rk_' });
    if (body.provider === 'razorpay' && !/^rzp_(test|live)_/.test(body.keyId)) throw new ValidationError({ keyId: 'A Razorpay key ID starts with rzp_' });
    if (body.enabled) await probeKeys(this.bases, body.provider, { keyId: body.keyId, secret });

    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments, [S.payments, S.invoices]);
      const webhookSecret = body.webhookSecret === undefined ? (existing?.webhookSecretEnc ? this.open(existing.webhookSecretEnc).secret : null) : body.webhookSecret;
      const currencies = body.currencies === undefined ? existing?.currencies ?? null : body.currencies?.map((c) => c.toUpperCase()) ?? null;
      await tx.query(
        `INSERT INTO sls_payment_gateways (workspace_id, organization_id, provider, enabled, key_id, secret_enc, webhook_secret_enc, webhook_token, currencies, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (workspace_id, provider) DO UPDATE
           SET enabled = EXCLUDED.enabled, key_id = EXCLUDED.key_id, secret_enc = EXCLUDED.secret_enc,
               webhook_secret_enc = EXCLUDED.webhook_secret_enc, currencies = EXCLUDED.currencies, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [
          workspaceId, scope.organizationId, body.provider, body.enabled, body.keyId, this.seal(secret), webhookSecret ? this.seal(webhookSecret) : null,
          existing?.webhookToken ?? randomUUID(), currencies, actor.userId,
        ],
      );
      await this.audit(tx, scope, 'gateway_saved', { provider: body.provider, enabled: body.enabled, keyChanged: !!body.secret });
    });
    return this.gateways(actor, workspaceId);
  }

  async removeGateway(actor: Actor, workspaceId: string, p: Provider) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments, [S.payments, S.invoices]);
      this.access.require(scope, S.payments, AccessLevel.UPDATE, 'Only payment managers can change payment gateways');
      await tx.query(`DELETE FROM sls_payment_gateways WHERE workspace_id = $1 AND provider = $2`, [workspaceId, p]);
      await this.audit(tx, scope, 'gateway_removed', { provider: p });
      return { provider: p, removed: true };
    });
  }

  // ---- links for staff

  /** The invoice's open pay link, creating one if there is none. */
  async linkForInvoice(actor: Actor, workspaceId: string, invoiceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments, [S.payments, S.invoices]);
      this.access.require(scope, S.payments, AccessLevel.WRITE, 'You cannot create payment links');
      const invoice = await this.invoice(tx, workspaceId, invoiceId, true);
      if (invoice.status !== 'sent' || money(invoice.amount - invoice.amountPaid) <= 0) {
        throw new ConflictError('PAY_INVOICE_STATE', invoice.status === 'paid' ? 'This invoice is already paid' : 'Only an issued invoice with a balance can be paid online');
      }
      const link = await this.openLink(tx, scope.organizationId, workspaceId, invoiceId, null, actor.userId);
      return this.staffShape(tx, link);
    });
  }

  async linksForInvoice(actor: Actor, workspaceId: string, invoiceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.invoices, [S.invoices, S.payments]);
      const links = await tx.query<LinkRow>(`${LINK} WHERE invoice_id = $1 AND workspace_id = $2 ORDER BY created_at DESC`, [invoiceId, workspaceId]);
      const out = [];
      for (const l of links) out.push(await this.staffShape(tx, l));
      const providers = await this.availableProviders(tx, workspaceId, (await this.invoice(tx, workspaceId, invoiceId, false)).currency);
      return { links: out, providers };
    });
  }

  async cancelLink(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments, [S.payments, S.invoices]);
      this.access.require(scope, S.payments, AccessLevel.WRITE, 'You cannot cancel payment links');
      const [link] = await tx.query<LinkRow>(`${LINK} WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      if (!link) throw new NotFoundError('Payment link', id);
      if (link.status !== 'open') throw new ConflictError('PAY_LINK_STATE', `This link is already ${link.status}`);
      await tx.query(`UPDATE sls_payment_links SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await this.audit(tx, scope, 'link_cancelled', { invoiceId: link.invoiceId });
      return { id, status: 'cancelled' };
    });
  }

  /** A pay link for an accepted quote: bills the quote first if nothing has been invoiced for it yet. */
  async linkForQuote(actor: Actor, workspaceId: string, quoteId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments, [S.payments, S.invoices]);
      this.access.require(scope, S.payments, AccessLevel.WRITE, 'You cannot create payment links');
      const invoiceId = await this.invoiceForQuote(tx, workspaceId, quoteId);
      const link = await this.openLink(tx, scope.organizationId, workspaceId, invoiceId, quoteId, actor.userId);
      return this.staffShape(tx, link);
    });
  }

  // ---- the customer's page

  async publicView(token: string) {
    return this.sql.read(async (tx) => {
      const link = await this.byToken(tx, token, false);
      return this.publicShape(tx, link);
    });
  }

  /** Starts a checkout for the link's current balance. */
  async publicCheckout(token: string, p: Provider) {
    const prepared = await this.sql.run(async (tx) => {
      const link = await this.byToken(tx, token, true);
      if (link.status !== 'open') throw new ConflictError('PAY_LINK_CLOSED', link.status === 'paid' ? 'This invoice is already paid' : 'This payment link was cancelled');
      const invoice = await this.invoice(tx, link.workspaceId, link.invoiceId, true);
      const balance = money(invoice.amount - invoice.amountPaid);
      if (invoice.status !== 'sent' || balance <= 0) throw new ConflictError('PAY_INVOICE_STATE', 'There is nothing left to pay on this invoice');
      const gateway = (await this.gatewayRows(tx, link.workspaceId)).find((g) => g.provider === p && g.enabled);
      if (!gateway || !this.accepts(gateway, invoice.currency)) throw new ConflictError('PAY_PROVIDER_OFF', `${PROVIDER_LABEL[p]} is not available for this payment`);
      const attemptId = randomUUID();
      const checkout = await startCheckout(this.bases, p, this.keys(gateway), {
        attemptId,
        linkToken: token,
        title: `Invoice ${invoice.number}`,
        description: invoice.customerName ? `Payment from ${invoice.customerName}` : `Invoice ${invoice.number}`,
        amount: balance,
        currency: invoice.currency,
        customerEmail: invoice.customerEmail,
        successUrl: `${this.config.frontendUrl}/pay/${token}?attempt=${attemptId}`,
        cancelUrl: `${this.config.frontendUrl}/pay/${token}?cancelled=1`,
      });
      await tx.query(
        `INSERT INTO sls_payment_attempts (id, workspace_id, link_id, invoice_id, provider, provider_ref, amount, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [attemptId, link.workspaceId, link.id, invoice.id, p, checkout.providerRef, balance, invoice.currency.toUpperCase()],
      );
      return { attemptId, provider: p, redirectUrl: checkout.redirectUrl, client: checkout.client };
    });
    return prepared;
  }

  /**
   * Called when the customer returns from checkout (with Razorpay's signed result, if any). Asks the provider
   * whether the money arrived and records it, so payment lands even before the webhook does.
   */
  async publicConfirm(token: string, attemptId: string, body: z.infer<typeof confirmBody>) {
    const attempt = await this.sql.read(async (tx) => {
      const link = await this.byToken(tx, token, false);
      const [a] = await tx.query<AttemptRow>(
        `SELECT id, link_id AS "linkId", invoice_id AS "invoiceId", provider, provider_ref AS "providerRef", amount::float AS amount, currency, status
           FROM sls_payment_attempts WHERE id = $1 AND link_id = $2`,
        [attemptId, link.id],
      );
      if (!a) throw new NotFoundError('Payment attempt', attemptId);
      return { link, attempt: a };
    });
    if (attempt.attempt.status !== 'paid') {
      const gateway = await this.sql.read(async (tx) => (await this.gatewayRows(tx, attempt.link.workspaceId)).find((g) => g.provider === attempt.attempt.provider));
      if (!gateway) throw new ConflictError('PAY_PROVIDER_OFF', 'This payment method is no longer available');
      const keys = this.keys(gateway);
      if (attempt.attempt.provider === 'razorpay' && body.razorpayPaymentId) {
        if (body.razorpayOrderId !== attempt.attempt.providerRef || !body.razorpaySignature
          || !verifyRazorpayCheckout(keys.secret, attempt.attempt.providerRef, body.razorpayPaymentId, body.razorpaySignature)) {
          throw new AuthenticationError('PAY_BAD_SIGNATURE', 'The payment confirmation could not be verified');
        }
      }
      const state = await checkoutState(this.bases, attempt.attempt.provider, keys, attempt.attempt.providerRef);
      if (state.status === 'paid') await this.settle(attempt.attempt.id, state.amount, state.currency, state.paymentRef);
      else if (state.status === 'failed') await this.fail(attempt.attempt.id, state.reason);
    }
    return this.publicView(token);
  }

  /** Provider webhooks: verifies the signature, then settles the matching checkout. */
  async webhook(p: Provider, webhookToken: string, raw: Buffer | undefined, headers: Record<string, string | string[] | undefined>) {
    if (!raw) throw new ValidationError({ body: 'Empty webhook body' });
    const gateway = await this.sql.read(async (tx) => {
      const [g] = await tx.query<GatewayRow & { workspaceId: string }>(
        `SELECT workspace_id AS "workspaceId", provider, enabled, key_id AS "keyId", secret_enc AS "secretEnc", webhook_secret_enc AS "webhookSecretEnc",
                webhook_token AS "webhookToken", currencies
           FROM sls_payment_gateways WHERE provider = $1 AND webhook_token = $2`,
        [p, webhookToken],
      );
      return g ?? null;
    });
    if (!gateway) throw new NotFoundError('Webhook');
    if (!gateway.webhookSecretEnc) throw new ConflictError('PAY_WEBHOOK_UNCONFIGURED', 'Add the webhook signing secret first');
    const secret = this.open(gateway.webhookSecretEnc).secret;
    const header = (name: string) => (typeof headers[name] === 'string' ? (headers[name] as string) : undefined);
    const verified = p === 'stripe' ? verifyStripeSignature(raw, header('stripe-signature'), secret) : verifyRazorpayWebhook(raw, header('x-razorpay-signature'), secret);
    if (!verified) throw new AuthenticationError('PAY_BAD_SIGNATURE', 'Webhook signature does not match');

    const event = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const ref = p === 'stripe' ? this.stripeRef(event) : this.razorpayRef(event);
    if (!ref) return { received: true, handled: false };
    const attempt = await this.sql.read(async (tx) => {
      const [a] = await tx.query<{ id: string; workspaceId: string }>(
        `SELECT id, workspace_id AS "workspaceId" FROM sls_payment_attempts WHERE provider = $1 AND provider_ref = $2`,
        [p, ref],
      );
      return a ?? null;
    });
    if (!attempt || attempt.workspaceId !== gateway.workspaceId) return { received: true, handled: false };
    const state = await checkoutState(this.bases, p, this.keys(gateway), ref);
    if (state.status === 'paid') await this.settle(attempt.id, state.amount, state.currency, state.paymentRef);
    return { received: true, handled: state.status === 'paid' };
  }

  /** The customer's quote page: whether an accepted quote can be paid online, and whether it already is. */
  async quotePayment(quoteToken: string) {
    return this.sql.read(async (tx) => {
      const quote = await this.quoteByToken(tx, quoteToken);
      if (quote.status !== 'accepted') return { payable: false, paid: false, payPath: null as string | null };
      const [existing] = await tx.query<{ status: string; token: string | null }>(
        `SELECT v.status, (SELECT l.token FROM sls_payment_links l WHERE l.invoice_id = v.id AND l.status IN ('open','paid') ORDER BY l.created_at DESC LIMIT 1) AS token
           FROM crm_invoices v WHERE v.quote_id = $1 AND v.deleted_at IS NULL AND v.status <> 'void'`,
        [quote.id],
      );
      if (existing?.status === 'paid') return { payable: false, paid: true, payPath: null };
      const providers = await this.availableProviders(tx, quote.workspaceId, quote.currency);
      const ordered = await tx.query(`SELECT 1 FROM sls_orders WHERE quote_id = $1 AND status <> 'cancelled' LIMIT 1`, [quote.id]);
      const payable = providers.length > 0 && (!ordered.length || !!existing);
      return { payable, paid: false, payPath: payable && existing?.token ? `/pay/${existing.token}` : null };
    });
  }

  /** The customer chose to pay: bills the accepted quote (once) and hands back its pay link. */
  async startQuotePayment(quoteToken: string) {
    return this.sql.run(async (tx) => {
      const quote = await this.quoteByToken(tx, quoteToken);
      const [org] = await tx.query<{ id: string }>(`SELECT organization_id AS id FROM core_workspaces WHERE id = $1`, [quote.workspaceId]);
      const invoiceId = await this.invoiceForQuote(tx, quote.workspaceId, quote.id);
      const link = await this.openLink(tx, org!.id, quote.workspaceId, invoiceId, quote.id, null);
      if (link.status !== 'open') throw new ConflictError('PAY_QUOTE_PAID', 'This quote is already paid');
      return { payPath: `/pay/${link.token}` };
    });
  }

  private async quoteByToken(tx: SqlExecutor, quoteToken: string) {
    const [quote] = await tx.query<{ id: string; workspaceId: string; status: string; currency: string }>(
      `SELECT id, workspace_id AS "workspaceId", status, currency FROM crm_quotes WHERE public_token = $1 AND deleted_at IS NULL`,
      [quoteToken],
    );
    if (!quote) throw new NotFoundError('Quote');
    return quote;
  }

  // ---- settlement

  /** Records a confirmed payment against the invoice exactly once per checkout. */
  private async settle(attemptId: string, paid: number, currency: string, paymentRef: string) {
    await this.sql.run(async (tx) => {
      const [a] = await tx.query<AttemptRow & { status: string }>(
        `SELECT id, link_id AS "linkId", invoice_id AS "invoiceId", provider, provider_ref AS "providerRef", amount::float AS amount, currency, status
           FROM sls_payment_attempts WHERE id = $1 FOR UPDATE`,
        [attemptId],
      );
      if (!a || a.status === 'paid') return;
      const [link] = await tx.query<LinkRow>(`${LINK} WHERE id = $1 FOR UPDATE`, [a.linkId]);
      const invoice = await this.invoice(tx, link!.workspaceId, a.invoiceId, true);
      if (currency.toUpperCase() !== invoice.currency.toUpperCase() || Math.abs(money(paid) - a.amount) > 0.005) {
        await tx.query(`UPDATE sls_payment_attempts SET status = 'unapplied', error = $2, payment_ref = $3, updated_at = now() WHERE id = $1`,
          [attemptId, `Provider reported ${paid} ${currency}, expected ${a.amount} ${a.currency}`, paymentRef]);
        this.logger.warn({ attemptId, paid, currency }, 'online payment amount mismatch');
        return;
      }
      const balance = money(invoice.amount - invoice.amountPaid);
      const applied = money(Math.min(a.amount, Math.max(balance, 0)));
      if (invoice.status === 'void' || applied <= 0) {
        await tx.query(`UPDATE sls_payment_attempts SET status = 'unapplied', error = $2, payment_ref = $3, updated_at = now() WHERE id = $1`,
          [attemptId, invoice.status === 'void' ? 'Invoice was voided' : 'Invoice was already settled', paymentRef]);
        return;
      }
      const paymentId = randomUUID();
      const number = await nextNumber(tx, link!.organizationId, 'sls_payment', SLS_PREFIXES);
      await tx.query(
        `INSERT INTO sls_payments (id, organization_id, workspace_id, number, company_id, invoice_id, amount, currency, method, reference, received_on, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'online',$9,current_date,$10)`,
        [paymentId, link!.organizationId, link!.workspaceId, number, invoice.companyId, invoice.id, applied, invoice.currency,
          `${PROVIDER_LABEL[a.provider]} ${paymentRef}`, `Paid online with ${PROVIDER_LABEL[a.provider]}`],
      );
      await tx.query(
        `UPDATE crm_invoices SET amount_paid = amount_paid + $2, status = CASE WHEN amount_paid + $2 >= amount THEN 'paid' ELSE status END, updated_at = now()
          WHERE id = $1`,
        [invoice.id, applied],
      );
      await tx.query(`UPDATE sls_payment_attempts SET status = 'paid', payment_id = $2, payment_ref = $3, updated_at = now() WHERE id = $1`, [attemptId, paymentId, paymentRef]);
      const left = money(invoice.amount - invoice.amountPaid - applied);
      if (left <= 0) {
        await tx.query(`UPDATE sls_payment_links SET status = 'paid', paid_at = now(), updated_at = now() WHERE invoice_id = $1 AND status = 'open'`, [invoice.id]);
        await tx.query(`UPDATE pos_orders SET status = 'paid' WHERE invoice_id = $1 AND status = 'awaiting_payment'`, [invoice.id]);
        await tx.query(`UPDATE shp_orders SET status = 'paid', updated_at = now() WHERE invoice_id = $1 AND status = 'placed'`, [invoice.id]);
      }
      await audit(tx, {
        organizationId: link!.organizationId, workspaceId: link!.workspaceId, actor: { type: 'system', id: null },
        entity: 'sls_payment', entityId: paymentId, entityRef: number, action: 'recorded',
        data: { invoiceId: invoice.id, amount: applied, provider: a.provider, paymentRef, online: true },
      });
    });
  }

  private fail(attemptId: string, reason: string) {
    return this.sql.run((tx) => tx.query(`UPDATE sls_payment_attempts SET status = 'failed', error = $2, updated_at = now() WHERE id = $1 AND status = 'started'`, [attemptId, reason]));
  }

  // ---- helpers

  private stripeRef(event: Record<string, unknown>): string | null {
    const type = String(event.type ?? '');
    if (!['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(type)) return null;
    const object = (event.data as { object?: { id?: string } } | undefined)?.object;
    return object?.id ?? null;
  }

  private razorpayRef(event: Record<string, unknown>): string | null {
    const type = String(event.event ?? '');
    if (!['payment.captured', 'order.paid', 'payment.authorized'].includes(type)) return null;
    const payload = event.payload as { payment?: { entity?: { order_id?: string } }; order?: { entity?: { id?: string } } } | undefined;
    return payload?.order?.entity?.id ?? payload?.payment?.entity?.order_id ?? null;
  }

  private async invoiceForQuote(tx: SqlExecutor, workspaceId: string, quoteId: string): Promise<string> {
    const [quote] = await tx.query<{ id: string; number: string | null; name: string; status: string; companyId: string | null; contactId: string | null;
      dealId: string | null; ownerUserId: string | null; currency: string; taxRate: number }>(
      `SELECT id, number, name, status, company_id AS "companyId", contact_id AS "contactId", deal_id AS "dealId", owner_user_id AS "ownerUserId",
              currency, tax_rate::float AS "taxRate"
         FROM crm_quotes WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [quoteId, workspaceId],
    );
    if (!quote) throw new NotFoundError('Quote', quoteId);
    if (quote.status !== 'accepted') throw new ConflictError('PAY_QUOTE_STATE', 'Only an accepted quote can be paid');
    const [existing] = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM crm_invoices WHERE quote_id = $1 AND deleted_at IS NULL AND status <> 'void' FOR UPDATE`,
      [quoteId],
    );
    if (existing) {
      if (existing.status === 'paid') throw new ConflictError('PAY_QUOTE_PAID', 'This quote is already paid');
      if (existing.status === 'draft') {
        await tx.query(`UPDATE crm_invoices SET status = 'sent', issued_on = coalesce(issued_on, current_date), updated_at = now() WHERE id = $1`, [existing.id]);
      }
      return existing.id;
    }
    // A quote already turned into an order is billed from that order, not twice.
    const [order] = await tx.query<{ id: string; number: string }>(`SELECT id, number FROM sls_orders WHERE quote_id = $1 AND status <> 'cancelled' LIMIT 1`, [quoteId]);
    if (order) throw new ConflictError('PAY_QUOTE_ORDERED', `This quote is on order ${order.number}; invoice the order and send that invoice's pay link`);
    if (!quote.companyId) throw new ValidationError({ quoteId: 'Link the quote to a customer first' });
    const lines = await tx.query<{ itemId: string | null; description: string; quantity: number; unitPrice: number; discountPct: number }>(
      `SELECT (SELECT i.id FROM scm_items i WHERE i.workspace_id = $2 AND i.deleted_at IS NULL AND lower(i.sku) = lower(p.sku) LIMIT 1) AS "itemId",
              l.description, l.quantity::float AS quantity, l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct"
         FROM crm_quote_lines l LEFT JOIN crm_products p ON p.id = l.product_id
        WHERE l.quote_id = $1 AND l.selected ORDER BY l.sort_order, l.created_at`,
      [quoteId, workspaceId],
    );
    if (!lines.length) throw new ValidationError({ quoteId: 'This quote has no lines' });
    const priced = lines.map((l) => ({ ...l, ...priceLine({ ...l, taxRate: quote.taxRate }) }));
    const subtotal = money(priced.reduce((s, l) => s + l.net, 0));
    const tax = money(priced.reduce((s, l) => s + l.tax, 0));
    const total = money(subtotal + tax);
    if (total <= 0) throw new ValidationError({ quoteId: 'This quote totals zero' });
    const [org] = await tx.query<{ id: string }>(`SELECT organization_id AS id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const [terms] = await tx.query<{ days: number | null }>(`SELECT payment_terms_days AS days FROM sls_customer_terms WHERE company_id = $1`, [quote.companyId]);
    const id = randomUUID();
    const number = await nextNumber(tx, org!.id, 'sls_invoice', SLS_PREFIXES);
    const issuedOn = todayIso();
    await tx.query(
      `INSERT INTO crm_invoices (id, workspace_id, company_id, contact_id, deal_id, invoice_number, amount, subtotal, tax_total, currency, status,
                                 due_on, notes, owner_user_id, issued_on, quote_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'sent',$11,$12,$13,$14,$15)`,
      [id, workspaceId, quote.companyId, quote.contactId, quote.dealId, number, total, subtotal, tax, quote.currency.toUpperCase(),
        addDaysIso(issuedOn, terms?.days ?? 0), `For quote ${quote.number ?? quote.name}`, quote.ownerUserId, issuedOn, quoteId],
    );
    for (const [i, l] of priced.entries()) {
      await tx.query(
        `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, item_id, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [randomUUID(), id, workspaceId, i + 1, l.itemId, l.description.slice(0, 500), l.quantity, l.unitPrice, l.discountPct, quote.taxRate, l.net, l.tax],
      );
    }
    await applyInvoiceTax(tx, workspaceId, id, { reprice: true, issue: true, currency: quote.currency });
    await audit(tx, {
      organizationId: org!.id, workspaceId, actor: { type: 'system', id: null }, entity: 'sls_invoice', entityId: id, entityRef: number,
      action: 'issued', data: { quoteId, total },
    });
    return id;
  }

  private async openLink(tx: SqlExecutor, organizationId: string, workspaceId: string, invoiceId: string, quoteId: string | null, userId: string | null) {
    const [open] = await tx.query<LinkRow>(`${LINK} WHERE invoice_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 1`, [invoiceId]);
    if (open) return open;
    const link: LinkRow = { id: randomUUID(), organizationId, workspaceId, token: randomUUID(), invoiceId, quoteId, status: 'open' };
    await tx.query(
      `INSERT INTO sls_payment_links (id, organization_id, workspace_id, token, invoice_id, quote_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [link.id, organizationId, workspaceId, link.token, invoiceId, quoteId, userId],
    );
    return link;
  }

  private async staffShape(tx: SqlExecutor, link: LinkRow) {
    const attempts = await tx.query(
      `SELECT id, provider, status, amount::float AS amount, currency, payment_ref AS "paymentRef", error, created_at AS "createdAt"
         FROM sls_payment_attempts WHERE link_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [link.id],
    );
    return { id: link.id, status: link.status, invoiceId: link.invoiceId, url: `${this.config.frontendUrl}/pay/${link.token}`, path: `/pay/${link.token}`, attempts };
  }

  private async publicShape(tx: SqlExecutor, link: LinkRow) {
    const invoice = await this.invoice(tx, link.workspaceId, link.invoiceId, false);
    const [seller] = await tx.query<{ workspace: string; organization: string }>(
      `SELECT w.name AS workspace, o.name AS organization FROM core_workspaces w JOIN core_organizations o ON o.id = w.organization_id WHERE w.id = $1`,
      [link.workspaceId],
    );
    const lines = await tx.query(
      `SELECT description, quantity::float AS quantity, net_amount::float AS net, tax_amount::float AS tax FROM sls_invoice_lines WHERE invoice_id = $1 ORDER BY line_no`,
      [invoice.id],
    );
    const balance = money(invoice.amount - invoice.amountPaid);
    const payable = link.status === 'open' && invoice.status === 'sent' && balance > 0;
    const providers = payable ? await this.availableProviders(tx, link.workspaceId, invoice.currency) : [];
    const state = link.status === 'paid' || invoice.status === 'paid' || balance <= 0 ? 'paid' : invoice.status === 'void' || link.status === 'cancelled' ? 'closed' : 'open';
    return {
      state,
      sellerName: seller?.workspace ?? seller?.organization ?? null,
      organizationName: seller?.organization ?? null,
      invoiceNumber: invoice.number,
      customerName: invoice.customerName,
      currency: invoice.currency.toUpperCase(),
      amount: invoice.amount,
      amountPaid: invoice.amountPaid,
      balance: Math.max(balance, 0),
      dueOn: invoice.dueOn,
      lines,
      providers: providers.map((p) => ({ provider: p, label: PROVIDER_LABEL[p] })),
      quoteToken: link.quoteId
        ? (await tx.query<{ token: string | null }>(`SELECT public_token AS token FROM crm_quotes WHERE id = $1`, [link.quoteId]))[0]?.token ?? null
        : null,
    };
  }

  private async availableProviders(tx: SqlExecutor, workspaceId: string, currency: string): Promise<Provider[]> {
    return (await this.gatewayRows(tx, workspaceId)).filter((g) => g.enabled && this.accepts(g, currency)).map((g) => g.provider);
  }

  private accepts(g: GatewayRow, currency: string): boolean {
    const c = currency.toUpperCase();
    if (g.currencies?.length) return g.currencies.includes(c);
    return g.provider === 'stripe' || (RAZORPAY_CURRENCIES as readonly string[]).includes(c);
  }

  private gatewayRows(tx: SqlExecutor, workspaceId: string) {
    return tx.query<GatewayRow>(
      `SELECT provider, enabled, key_id AS "keyId", secret_enc AS "secretEnc", webhook_secret_enc AS "webhookSecretEnc",
              webhook_token AS "webhookToken", currencies
         FROM sls_payment_gateways WHERE workspace_id = $1 ORDER BY provider`,
      [workspaceId],
    );
  }

  private async invoice(tx: SqlExecutor, workspaceId: string, id: string, lock: boolean): Promise<InvoiceRow> {
    const [row] = await tx.query<InvoiceRow>(
      `SELECT x.id, x.invoice_number AS number, x.status, x.amount::float AS amount, x.amount_paid::float AS "amountPaid", x.currency,
              x.company_id AS "companyId", x.contact_id AS "contactId", x.due_on::text AS "dueOn", c.name AS "customerName",
              coalesce(ct.email, c.email) AS "customerEmail"
         FROM crm_invoices x LEFT JOIN crm_companies c ON c.id = x.company_id LEFT JOIN crm_contacts ct ON ct.id = x.contact_id
        WHERE x.id = $1 AND x.workspace_id = $2 AND x.deleted_at IS NULL ${lock ? 'FOR UPDATE OF x' : ''}`,
      [id, workspaceId],
    );
    if (!row) throw new NotFoundError('Invoice', id);
    return row;
  }

  private async byToken(tx: SqlExecutor, token: string, lock: boolean): Promise<LinkRow> {
    const [link] = await tx.query<LinkRow>(`${LINK} WHERE token = $1 ${lock ? 'FOR UPDATE' : ''}`, [token]);
    if (!link) throw new NotFoundError('Payment link');
    return link;
  }

  private keys(g: GatewayRow): GatewayKeys {
    return { keyId: g.keyId, secret: this.open(g.secretEnc).secret };
  }

  private seal(secret: string) {
    return encryptJson(this.secretKey, { secret });
  }

  private open(blob: string): { secret: string } {
    try {
      return decryptJson(this.secretKey, blob) as { secret: string };
    } catch {
      throw new DomainError('PAY_KEY_UNREADABLE', 'The stored payment key cannot be read; enter it again');
    }
  }

  private webhookUrl(p: Provider, token: string) {
    return `${this.config.apiPublicUrl}/api/v1/public/payments/webhooks/${p}/${token}`;
  }

  private audit(tx: SqlExecutor, scope: SupplyScope, action: string, data: Record<string, unknown>) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity: 'sls_payment_gateway', entityId: null, action, data });
  }
}
