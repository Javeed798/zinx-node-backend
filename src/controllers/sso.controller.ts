import type { Request, Response } from 'express';
import { z } from 'zod';

import type { AppConfig } from '../config/app-config.js';
import { AuthSessionResponseDto } from '../dtos/user-response.dto.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { setRefreshCookie } from '../http/refresh-cookie.js';
import { zodDetails } from '../http/zod-details.js';
import type { SsoService } from '../services/sso.service.js';

const discoverQuery = z.object({ email: z.string().trim().email() });
const startQuery = z.object({ provider: z.enum(['saml', 'oidc']), next: z.string().max(500).optional() });
const exchangeBody = z.object({ code: z.string().min(20).max(200) }).strict();
const secretBody = z.object({ clientSecret: z.string().min(1).max(2000).nullable() }).strict();

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
  return parsed.data;
}

export class SsoController {
  constructor(
    private readonly sso: SsoService,
    private readonly config: AppConfig,
  ) {}

  discover = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.sso.discover(parse(discoverQuery, req.query).email));
  };

  start = async (req: Request, res: Response): Promise<void> => {
    const query = parse(startQuery, req.query);
    res.redirect(302, await this.sso.start(query.provider, query.next));
  };

  samlAcs = async (req: Request, res: Response): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, string>;
    res.redirect(303, await this.sso.samlCallback(body));
  };

  oidcCallback = async (req: Request, res: Response): Promise<void> => {
    res.redirect(302, await this.sso.oidcCallback(req.query as Record<string, unknown>));
  };

  exchange = async (req: Request, res: Response): Promise<void> => {
    const { code } = parse(exchangeBody, req.body);
    const result = await this.sso.exchange(code, { userAgent: req.get('user-agent') ?? undefined, ip: req.ip });
    setRefreshCookie(res, result.tokens.refreshToken, this.config);
    res.json(
      new AuthSessionResponseDto({
        ...result.tokens,
        user: result.user,
        organization: result.organization,
        workspace: result.workspace,
        onboarding: result.onboarding,
        roleIds: result.roleIds,
        isSuper: result.isSuper,
        isOrgAdmin: result.isOrgAdmin,
        canInvite: result.canInvite,
      }),
    );
  };

  metadata = async (_req: Request, res: Response): Promise<void> => {
    res.type('application/samlmetadata+xml').send(await this.sso.samlMetadata());
  };

  adminConfig = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.sso.adminConfig(actorOf(req)));
  };

  setOidcSecret = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.sso.setOidcSecret(actorOf(req), parse(secretBody, req.body).clientSecret));
  };
}
