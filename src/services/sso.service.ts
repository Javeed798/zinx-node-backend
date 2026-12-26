import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { SAML, ValidateInResponseTo, type CacheProvider, type Profile } from '@node-saml/node-saml';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';

import type { RedisClient } from '../cache/redis-client.js';
import type { Clock } from '../common/clock.js';
import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type { Database } from '../database/database.js';
import { Member } from '../entities/member.js';
import type { Organization } from '../entities/organization.js';
import { User } from '../entities/user.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { DomainError } from '../errors/domain-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';
import type { MemberRepository } from '../repositories/member.repository.js';
import type { OrganizationRepository } from '../repositories/organization.repository.js';
import type { RoleRepository } from '../repositories/role.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { WorkspaceRepository } from '../repositories/workspace.repository.js';
import { hashToken, randomToken } from '../security/token-hash.js';
import type { Actor } from '../types/actor.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import type { AuthenticatedResult, AuthService } from './auth.service.js';
import { decryptJson, encryptJson } from './automation-crypto.js';
import type { OidcConfig, SamlConfig, SettingsProfile } from './workspace-settings.types.js';
import type { WorkspaceSettingsReader } from './workspace-settings-reader.js';

export type SsoProvider = 'saml' | 'oidc';

type LoginState = { provider: SsoProvider; next: string; nonce?: string; verifier?: string };
type Identity = { subject: string; email: string; firstName: string | null; lastName: string | null };
type OidcDiscovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };

const STATE_TTL_SECONDS = 600;
const EXCHANGE_TTL_SECONDS = 120;
const DISCOVERY_TTL_MS = 10 * 60 * 1000;

const EMAIL_ATTRIBUTES = [
  'email',
  'mail',
  'urn:oid:0.9.2342.19200300.100.1.3',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
];
const FIRST_NAME_ATTRIBUTES = ['firstName', 'givenName', 'urn:oid:2.5.4.42', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname'];
const LAST_NAME_ATTRIBUTES = ['lastName', 'sn', 'surname', 'urn:oid:2.5.4.4', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname'];

function safeNext(next: string | undefined): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') ? next.slice(0, 500) : '/';
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

function domainAllowed(email: string, domains: string[]): boolean {
  if (domains.length === 0) return true;
  const d = domainOf(email);
  return domains.some((x) => x.toLowerCase().replace(/^@/, '') === d);
}

function firstString(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    const v = Array.isArray(value) ? value[0] : value;
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function pemCertificate(raw: string): string {
  const body = raw.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  return body;
}

/** SAML 2.0 and OpenID Connect sign-in for the organization, with optional just-in-time accounts. */
export class SsoService {
  private discoveryCache = new Map<string, { at: number; doc: OidcDiscovery }>();

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly clock: Clock,
    private readonly sql: UnitOfWork,
    private readonly database: Database,
    private readonly redis: RedisClient,
    private readonly settings: WorkspaceSettingsReader,
    private readonly organizations: OrganizationRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly users: UserRepository,
    private readonly roles: RoleRepository,
    private readonly members: MemberRepository,
    private readonly hasher: PasswordHasher,
    private readonly auth: AuthService,
    private readonly secretKey: string,
    private readonly entitlements: EntitlementService | null = null,
  ) {}

  get urls() {
    const base = `${this.config.apiPublicUrl}/api/v1/auth/sso`;
    return {
      samlEntityId: `${base}/saml/metadata`,
      samlAcsUrl: `${base}/saml/acs`,
      samlMetadataUrl: `${base}/saml/metadata`,
      oidcRedirectUri: `${base}/oidc/callback`,
    };
  }

  /** Which single sign-on applies to this email, and whether it is mandatory. */
  async discover(email: string): Promise<{ provider: SsoProvider | null; required: boolean }> {
    const context = await this.context();
    if (context === null) return { provider: null, required: false };
    const { security } = context.profile;
    const provider = this.providerFor(security.saml, security.oidc, email);
    if (provider === null) return { provider: null, required: false };
    const domains = provider === 'saml' ? security.saml.enforceDomains : security.oidc.enforceDomains;
    const required = !security.allowPasswordLogin || (domains.length > 0 && domainAllowed(email, domains));
    return { provider, required };
  }

  async start(provider: SsoProvider, next: string | undefined): Promise<string> {
    const context = await this.requireContext();
    const state = randomToken();
    if (provider === 'saml') {
      const saml = this.saml(context.profile.security.saml);
      await this.saveState(state, { provider, next: safeNext(next) });
      return saml.getAuthorizeUrlAsync(state, undefined, {});
    }
    const oidc = this.requireOidc(context.profile.security.oidc);
    const doc = await this.oidcDiscovery(oidc.issuer!);
    const verifier = randomBytes(32).toString('base64url');
    const nonce = randomToken();
    await this.saveState(state, { provider, next: safeNext(next), nonce, verifier });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: oidc.clientId!,
      redirect_uri: this.urls.oidcRedirectUri,
      scope: [...new Set(['openid', 'email', ...oidc.scopes])].join(' '),
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return `${doc.authorization_endpoint}?${params.toString()}`;
  }

  /** IdP posts the SAML response here; returns where to send the browser next. */
  async samlCallback(body: Record<string, string>): Promise<string> {
    return this.finish(async () => {
      const context = await this.requireContext();
      const state = await this.takeState(body.RelayState, 'saml');
      const { profile } = await this.saml(context.profile.security.saml).validatePostResponseAsync(body);
      if (!profile) throw new AuthenticationError('SSO_FAILED', 'The identity provider did not return a user');
      const identity = this.samlIdentity(profile);
      return { state, user: await this.resolveUser(context, 'saml', identity) };
    });
  }

  async oidcCallback(query: Record<string, unknown>): Promise<string> {
    return this.finish(async () => {
      if (typeof query.error === 'string') {
        throw new AuthenticationError('SSO_FAILED', String(query.error_description ?? query.error));
      }
      const context = await this.requireContext();
      const state = await this.takeState(typeof query.state === 'string' ? query.state : undefined, 'oidc');
      if (typeof query.code !== 'string') throw new AuthenticationError('SSO_FAILED', 'The identity provider did not return a code');
      const oidc = this.requireOidc(context.profile.security.oidc);
      const identity = await this.oidcIdentity(context.organization.id, oidc, query.code, state);
      return { state, user: await this.resolveUser(context, 'oidc', identity) };
    });
  }

  /** Frontend trades the one-time code from the callback redirect for a session. */
  async exchange(code: string, meta: { userAgent?: string; ip?: string }): Promise<AuthenticatedResult> {
    const raw = await this.redis.take(`znx:sso:exchange:${hashToken(code)}`);
    if (raw === null) throw new AuthenticationError('SSO_CODE_EXPIRED', 'This sign-in link expired. Try again');
    const { userId } = JSON.parse(raw) as { userId: string };
    const user = await this.users.findById(userId);
    if (user === null) throw new AuthenticationError('SSO_CODE_EXPIRED', 'This sign-in link expired. Try again');
    user.assertCanLogin(this.clock.now());
    user.recordSuccessfulLogin(this.clock);
    await this.users.save(user);
    return this.auth.issueSessionForUser(user, meta);
  }

  async samlMetadata(): Promise<string> {
    const context = await this.requireContext();
    return this.saml(context.profile.security.saml, true).generateServiceProviderMetadata(null, null);
  }

  /** What admins paste into their IdP, plus whether the OIDC secret is stored. */
  async adminConfig(actor: Actor) {
    this.assertAdmin(actor);
    const rows = await this.sql.read((tx) =>
      tx.query<{ set: boolean }>(
        `SELECT oidc_client_secret_enc IS NOT NULL AS set FROM core_sso_secrets WHERE organization_id = $1`,
        [actor.organizationId],
      ),
    );
    return { ...this.urls, oidcClientSecretSet: rows[0]?.set ?? false };
  }

  async setOidcSecret(actor: Actor, secret: string | null): Promise<{ oidcClientSecretSet: boolean }> {
    this.assertAdmin(actor);
    const sealed = secret ? encryptJson(this.secretKey, { secret }) : null;
    await this.sql.run((tx) =>
      tx.query(
        `INSERT INTO core_sso_secrets (organization_id, oidc_client_secret_enc, updated_by, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (organization_id) DO UPDATE
           SET oidc_client_secret_enc = EXCLUDED.oidc_client_secret_enc, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [actor.organizationId, sealed, actor.userId],
      ),
    );
    return { oidcClientSecretSet: sealed !== null };
  }

  private assertAdmin(actor: Actor): void {
    if ((!actor.isOrgAdmin && !actor.isSuper) || actor.organizationId === null) {
      throw new AuthorizationError('FORBIDDEN', 'Only organization admins can manage single sign-on');
    }
  }

  private providerFor(saml: SamlConfig, oidc: OidcConfig, email: string): SsoProvider | null {
    const samlReady = saml.enabled && Boolean(saml.ssoUrl && saml.certificate);
    const oidcReady = oidc.enabled && Boolean(oidc.issuer && oidc.clientId);
    if (samlReady && saml.enforceDomains.length > 0 && domainAllowed(email, saml.enforceDomains)) return 'saml';
    if (oidcReady && oidc.enforceDomains.length > 0 && domainAllowed(email, oidc.enforceDomains)) return 'oidc';
    if (samlReady && saml.enforceDomains.length === 0) return 'saml';
    if (oidcReady && oidc.enforceDomains.length === 0) return 'oidc';
    return null;
  }

  private async context(): Promise<{ organization: Organization; profile: SettingsProfile } | null> {
    const organization = await this.organizations.findAlive();
    if (organization === null) return null;
    return { organization, profile: await this.settings.profileForOrganization(organization.id) };
  }

  private async requireContext() {
    const context = await this.context();
    if (context === null) throw new DomainError('SSO_NOT_CONFIGURED', 'Single sign-on is not set up');
    return context;
  }

  private requireOidc(oidc: OidcConfig): OidcConfig {
    if (!oidc.enabled || !oidc.issuer || !oidc.clientId) throw new DomainError('SSO_NOT_CONFIGURED', 'OpenID Connect sign-in is not set up');
    return oidc;
  }

  private saml(config: SamlConfig, metadataOnly = false): SAML {
    if (!metadataOnly && (!config.enabled || !config.ssoUrl || !config.certificate)) {
      throw new DomainError('SSO_NOT_CONFIGURED', 'SAML sign-in is not set up');
    }
    const prefix = 'znx:saml:request:';
    const cacheProvider: CacheProvider = {
      saveAsync: async (key, value) => {
        await this.redis.set(prefix + key, value, STATE_TTL_SECONDS);
        return { value, createdAt: Date.now() };
      },
      getAsync: (key) => this.redis.get(prefix + key),
      removeAsync: async (key) => (key === null ? null : this.redis.take(prefix + key)),
      consumeAsync: (key) => this.redis.take(prefix + key),
    };
    return new SAML({
      entryPoint: config.ssoUrl ?? undefined,
      issuer: this.urls.samlEntityId,
      callbackUrl: this.urls.samlAcsUrl,
      idpCert: config.certificate ? pemCertificate(config.certificate) : 'unset',
      idpIssuer: config.entityId ?? undefined,
      audience: this.urls.samlEntityId,
      identifierFormat: null,
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: false,
      acceptedClockSkewMs: 60_000,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: STATE_TTL_SECONDS * 1000,
      cacheProvider,
    });
  }

  private samlIdentity(profile: Profile): Identity {
    const attrs = profile as unknown as Record<string, unknown>;
    const nameId = typeof profile.nameID === 'string' ? profile.nameID : '';
    const email = firstString(attrs, EMAIL_ATTRIBUTES) ?? (nameId.includes('@') ? nameId : null);
    if (!email) throw new AuthenticationError('SSO_NO_EMAIL', 'The identity provider did not send an email address');
    if (!nameId) throw new AuthenticationError('SSO_FAILED', 'The identity provider did not send a NameID');
    return {
      subject: nameId,
      email: email.toLowerCase(),
      firstName: firstString(attrs, FIRST_NAME_ATTRIBUTES),
      lastName: firstString(attrs, LAST_NAME_ATTRIBUTES),
    };
  }

  private async oidcIdentity(organizationId: string, oidc: OidcConfig, code: string, state: LoginState): Promise<Identity> {
    const doc = await this.oidcDiscovery(oidc.issuer!);
    const secret = await this.oidcSecret(organizationId);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.urls.oidcRedirectUri,
      client_id: oidc.clientId!,
      code_verifier: state.verifier ?? '',
    });
    if (secret) body.set('client_secret', secret);
    const res = await fetch(doc.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    const tokens = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string; error_description?: string };
    if (!res.ok || !tokens.id_token) {
      throw new AuthenticationError('SSO_FAILED', tokens.error_description ?? tokens.error ?? 'The identity provider refused the sign-in');
    }
    const { payload } = await jwtVerify(tokens.id_token, createRemoteJWKSet(new URL(doc.jwks_uri)), {
      issuer: doc.issuer,
      audience: oidc.clientId!,
      clockTolerance: 60,
    }).catch(() => {
      throw new AuthenticationError('SSO_FAILED', 'The identity token could not be verified');
    });
    if (payload.nonce !== state.nonce) throw new AuthenticationError('SSO_FAILED', 'The identity token does not match this sign-in');
    return this.claimsIdentity(payload);
  }

  private claimsIdentity(payload: JWTPayload): Identity {
    const claims = payload as Record<string, unknown>;
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
    if (!email) throw new AuthenticationError('SSO_NO_EMAIL', 'The identity provider did not send an email address');
    if (claims.email_verified === false) throw new AuthenticationError('SSO_NO_EMAIL', 'Your email is not verified with the identity provider');
    if (!payload.sub) throw new AuthenticationError('SSO_FAILED', 'The identity token has no subject');
    return {
      subject: payload.sub,
      email,
      firstName: typeof claims.given_name === 'string' ? claims.given_name : null,
      lastName: typeof claims.family_name === 'string' ? claims.family_name : null,
    };
  }

  private async oidcDiscovery(issuer: string): Promise<OidcDiscovery> {
    const key = issuer.replace(/\/$/, '');
    const cached = this.discoveryCache.get(key);
    if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.doc;
    const res = await fetch(`${key}/.well-known/openid-configuration`, { headers: { accept: 'application/json' } }).catch(() => null);
    const doc = res?.ok ? ((await res.json()) as OidcDiscovery) : null;
    if (!doc?.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new DomainError('SSO_NOT_CONFIGURED', 'Could not read the identity provider configuration from the issuer URL');
    }
    this.discoveryCache.set(key, { at: Date.now(), doc });
    return doc;
  }

  private async oidcSecret(organizationId: string): Promise<string | null> {
    const rows = await this.sql.read((tx) =>
      tx.query<{ enc: string | null }>(`SELECT oidc_client_secret_enc AS enc FROM core_sso_secrets WHERE organization_id = $1`, [organizationId]),
    );
    const enc = rows[0]?.enc;
    return enc ? String(decryptJson(this.secretKey, enc).secret) : null;
  }

  /** Linked identity first, then an existing account with the same email, then a new account if allowed. */
  private async resolveUser(
    context: { organization: Organization; profile: SettingsProfile },
    provider: SsoProvider,
    identity: Identity,
  ): Promise<User> {
    const orgId = context.organization.id;
    const linked = await this.sql.read((tx) =>
      tx.query<{ userId: string }>(
        `SELECT user_id AS "userId" FROM core_sso_identities WHERE organization_id = $1 AND provider = $2 AND subject = $3`,
        [orgId, provider, identity.subject],
      ),
    );
    let user = linked[0] ? await this.users.findById(linked[0].userId) : null;

    if (user === null) {
      const existing = await this.users.findByEmail(User.assertEmail(identity.email));
      if (existing !== null) {
        if (existing.organizationId !== orgId) {
          throw new AuthorizationError('SSO_WRONG_ORGANIZATION', 'This account belongs to a different organization');
        }
        user = existing;
      } else {
        user = await this.provision(context, provider, identity);
      }
    }

    await this.sql.run((tx) =>
      tx.query(
        `INSERT INTO core_sso_identities (id, organization_id, user_id, provider, subject, email, last_login_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (organization_id, provider, subject)
           DO UPDATE SET email = EXCLUDED.email, last_login_at = now()`,
        [randomUUID(), orgId, user!.id, provider, identity.subject, identity.email],
      ),
    );
    return user!;
  }

  private async provision(
    context: { organization: Organization; profile: SettingsProfile },
    provider: SsoProvider,
    identity: Identity,
  ): Promise<User> {
    const { security } = context.profile;
    const config = provider === 'saml' ? security.saml : security.oidc;
    if (!config.jitProvisioning) {
      throw new AuthorizationError('SSO_NO_ACCOUNT', 'There is no account for this email yet. Ask an admin to invite you');
    }
    if (!domainAllowed(identity.email, config.enforceDomains) || !domainAllowed(identity.email, security.emailDomainAllowlist)) {
      throw new AuthorizationError('SSO_NO_ACCOUNT', 'Accounts for this email domain must be invited by an admin');
    }
    if (this.entitlements) await this.entitlements.requireSeat(context.organization.id);
    const role = await this.roles.findSystemBySlug('member');
    if (role === null) throw new DomainError('ROLE_MISSING', 'The default member role is not configured');
    const workspace = await this.workspaces.findFirstInOrganization(context.organization.id);

    const local = identity.email.slice(0, identity.email.indexOf('@'));
    const user = User.register(
      {
        email: identity.email,
        passwordHash: await this.hasher.hash(randomToken()),
        firstName: (identity.firstName ?? local).slice(0, 100) || 'New',
        lastName: (identity.lastName ?? 'User').slice(0, 100) || 'User',
      },
      this.clock,
    );
    user.markEmailVerified(this.clock);
    user.attachOrganization(context.organization.id, this.clock);
    user.setLastWorkspaceId(workspace?.id ?? null, this.clock);

    await this.database.transaction(async (manager) => {
      await this.users.save(user, manager);
      await this.roles.assignUser({ userId: user.id, roleId: role.id }, manager);
      if (workspace) {
        await this.members.save(
          Member.grant({ workspaceId: workspace.id, userId: user.id, role: 'member', seatType: 'full' }, this.clock),
          manager,
        );
      }
    });
    this.logger.info({ userId: user.id, provider }, 'sso account provisioned');
    return user;
  }

  private async saveState(state: string, value: LoginState): Promise<void> {
    await this.redis.set(`znx:sso:state:${hashToken(state)}`, JSON.stringify(value), STATE_TTL_SECONDS);
  }

  private async takeState(state: string | undefined, provider: SsoProvider): Promise<LoginState> {
    const raw = state ? await this.redis.take(`znx:sso:state:${hashToken(state)}`) : null;
    const parsed = raw ? (JSON.parse(raw) as LoginState) : null;
    if (parsed === null || parsed.provider !== provider) {
      throw new AuthenticationError('SSO_STATE', 'This sign-in expired or was not started here. Try again');
    }
    return parsed;
  }

  /** Callback errors become a redirect back to the login page with a readable message. */
  private async finish(work: () => Promise<{ state: LoginState; user: User }>): Promise<string> {
    const front = this.config.frontendUrl;
    try {
      const { state, user } = await work();
      user.assertCanLogin(this.clock.now());
      const code = randomToken();
      await this.redis.set(`znx:sso:exchange:${hashToken(code)}`, JSON.stringify({ userId: user.id }), EXCHANGE_TTL_SECONDS);
      return `${front}/sso/callback?${new URLSearchParams({ code, next: state.next }).toString()}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Single sign-on failed';
      this.logger.warn({ err: message }, 'sso callback failed');
      return `${front}/login?${new URLSearchParams({ sso_error: message }).toString()}`;
    }
  }
}
