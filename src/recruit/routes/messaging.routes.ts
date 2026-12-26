import express, { type Request, type RequestHandler, Router } from 'express';
import { z } from 'zod';

import { parse } from '../../controllers/people/leave-parse.js';
import type { CandidatePhoneService } from '../messaging/candidate-phone.service.js';
import type { TextOutbox } from '../messaging/text-outbox.js';

const startBody = z.object({ phone: z.string().trim().min(6).max(32) });
const confirmBody = z.object({ code: z.string().trim().max(12), consent: z.boolean().default(false) });
const optInBody = z.object({ smsOptIn: z.boolean(), consent: z.boolean().optional() });

/** Mounted under `/api/v1/careers/me` (candidate auth applied): the candidate's texting number and consent. */
export function createPortalPhoneRouter(deps: { phones: CandidatePhoneService; codeLimit?: RequestHandler }): Router {
  const r = Router();
  const accountOf = (req: Request) => (req.candidate as { accountId: string }).accountId;
  const codeLimit: RequestHandler = deps.codeLimit ?? ((_req, _res, next) => next());
  r.get('/phone', async (req, res) => {
    res.json(await deps.phones.get(accountOf(req)));
  });
  r.post('/phone', codeLimit, async (req, res) => {
    res.json(await deps.phones.startVerification(accountOf(req), parse(startBody, req.body)));
  });
  r.post('/phone/verify', async (req, res) => {
    res.json(await deps.phones.confirm(accountOf(req), parse(confirmBody, req.body)));
  });
  r.patch('/phone', async (req, res) => {
    res.json(await deps.phones.setOptIn(accountOf(req), parse(optInBody, req.body)));
  });
  r.delete('/phone', async (req, res) => {
    res.json(await deps.phones.remove(accountOf(req)));
  });
  return r;
}

/**
 * Provider webhooks, mounted at `/api/v1/integrations/messaging`. Unauthenticated by design;
 * every request must carry a valid provider signature over the exact public URL and body.
 */
export function createTextWebhookRouter(deps: { texts: TextOutbox; apiPublicUrl: string }): Router {
  const r = Router();
  r.use(express.urlencoded({ extended: false, limit: '64kb' }));
  const verified: RequestHandler = (req, res, next) => {
    const params = Object.fromEntries(Object.entries((req.body ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    const url = `${deps.apiPublicUrl.replace(/\/$/, '')}${req.originalUrl}`;
    if (req.params.provider !== 'twilio' || !deps.texts.channel.verifyWebhook({ url, params, signature: req.get('x-twilio-signature') ?? null })) {
      res.status(403).json({ code: 'INVALID_SIGNATURE', message: 'Webhook signature is invalid' });
      return;
    }
    res.locals.params = params;
    next();
  };
  r.post('/:provider/status', verified, async (_req, res) => {
    await deps.texts.applyReceipt(res.locals.params as Record<string, string>);
    res.status(204).end();
  });
  r.post('/:provider/inbound', verified, async (_req, res) => {
    await deps.texts.handleInbound(res.locals.params as Record<string, string>);
    // Empty TwiML: we never auto-reply (the provider's own STOP confirmation is enough).
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  });
  return r;
}
