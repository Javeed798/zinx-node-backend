import type { NavSeeder } from '../catalog/nav-seeder.js';
import type { RoleSeeder } from '../catalog/role-seeder.js';
import type { Clock } from '../common/clock.js';
import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type { Database } from '../database/database.js';
import { AuthOtp } from '../entities/auth-otp.js';
import type { Organization } from '../entities/organization.js';
import { Session } from '../entities/session.js';
import { User } from '../entities/user.js';
import type { Workspace } from '../entities/workspace.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { ExternalServiceError } from '../errors/external-service-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { RateLimitError } from '../errors/rate-limit-error.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';
import type { TokenSigner } from '../ports/token-signer.port.js';
import type { AuthOtpRepository } from '../repositories/auth-otp.repository.js';
import type { OrganizationRepository } from '../repositories/organization.repository.js';
import type { RoleRepository, RoleSummary } from '../repositories/role.repository.js';
import type { SessionRepository } from '../repositories/session.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { WorkspaceRepository } from '../repositories/workspace.repository.js';
import { hashToken } from '../security/token-hash.js';
import type { Actor } from '../types/actor.js';
import type { OnboardingStep } from '../types/organization.js';
import type { RedisClient } from '../cache/redis-client.js';
import { OutboxMessageBuilder, Topics } from '../platform/messaging/message.js';
import type { OutboxRelay } from '../platform/messaging/outbox.js';
import type { SessionCache } from './session-cache.js';
import type { WorkspacePolicyGuard } from './workspace-policy-guard.js';
import type { WorkspaceSettingsReader } from './workspace-settings-reader.js';

export interface SignupInput {
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly password: string;
  readonly phone?: string;
  readonly timezone?: string;
  readonly locale?: string;
}

export interface AuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly tokenType: 'Bearer';
}

export interface AuthenticatedResult {
  readonly tokens: AuthTokens;
  readonly user: User;
  readonly organization: Organization | null;
  readonly workspace: Workspace | null;
  readonly onboarding: OnboardingStep;
  readonly roleIds: string[];
  readonly isSuper: boolean;
  readonly isOrgAdmin: boolean;
  readonly canInvite: boolean;
}

export class AuthService {
  constructor(
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly database: Database,
    private readonly hasher: PasswordHasher,
    private readonly mailer: Mailer,
    private readonly tokens: TokenSigner,
    private readonly users: UserRepository,
    private readonly otps: AuthOtpRepository,
    private readonly sessions: SessionRepository,
    private readonly organizations: OrganizationRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly roles: RoleRepository,
    private readonly sessionCache: SessionCache,
    private readonly redis: RedisClient,
    private readonly outbox: OutboxRelay,
    private readonly navSeeder: NavSeeder,
    private readonly roleSeeder: RoleSeeder,
    private readonly settingsReader: WorkspaceSettingsReader,
    private readonly policy: WorkspacePolicyGuard,
  ) {}

  async signup(input: SignupInput): Promise<User> {
    User.assertPassword(input.password);
    const email = User.assertEmail(input.email);

    const existing = await this.users.findByEmail(email);
    if (existing !== null) {
      throw new ConflictError(
        'EMAIL_TAKEN',
        'An account with this email already exists',
        { email },
      );
    }

    const living = await this.users.countAlive();
    if (living > 0) {
      throw new ConflictError(
        'SIGNUP_CLOSED',
        'This organization already has an owner. Ask an admin to invite you',
      );
    }

    const passwordHash = await this.hasher.hash(input.password);
    const user = User.register(
      {
        email,
        passwordHash,
        firstName: input.firstName,
        lastName: input.lastName,
        phone: input.phone,
        timezone: input.timezone,
        locale: input.locale,
      },
      this.clock,
    );

    const { otp, code } = AuthOtp.issue(
      {
        userId: user.id,
        purpose: 'email_verify',
        ttlSeconds: this.config.authOtpTtlSeconds,
        pepper: this.config.authOtpPepper,
      },
      this.clock,
    );

    try {
      await this.database.transaction(async (manager) => {
        await this.users.save(user, manager);
        await this.roleSeeder.assignAllSystemRoles(user.id, manager);
        await this.otps.save(otp, manager);
        await this.navSeeder.ensure(manager);
        await this.roleSeeder.seedSpecialistGrants(manager);
      });

      await this.sendOtpEmail(user.email, code, 'email_verify');
      return user;
    } catch (error) {
      try {
        await this.users.removeFailedSignup(user.id);
        this.logger.warn(
          {
            email: user.email,
            err: error instanceof Error ? error.message : String(error),
          },
          'signup rolled back — account was not kept',
        );
      } catch (cleanupError) {
        this.logger.error(
          {
            email: user.email,
            err: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          },
          'signup failed and the incomplete account could not be removed',
        );
      }
      throw error;
    }
  }

  async verifyEmail(
    email: string,
    code: string,
    meta: { userAgent?: string; ip?: string },
  ): Promise<AuthenticatedResult> {
    const user = await this.requireUserByEmail(email);
    const otp = await this.requireOtp(user.id, 'email_verify');
    otp.assertMatch(code, this.config.authOtpPepper, this.clock.now());
    otp.consume(this.clock.now());
    user.markEmailVerified(this.clock);
    await this.otps.save(otp);
    await this.users.save(user);
    return this.openSession(user, meta);
  }

  async resendVerification(email: string): Promise<void> {
    const user = await this.users.findByEmail(User.assertEmail(email));

    if (user === null || user.isEmailVerified) {
      return;
    }

    await this.issueAndSend(user, 'email_verify');
  }

  async login(
    email: string,
    password: string,
    meta: { userAgent?: string; ip?: string },
  ): Promise<AuthenticatedResult> {
    const normalised = User.assertEmail(email);
    await this.assertLoginNotRateLimited(normalised);

    const user = await this.users.findByEmail(normalised);
    const matches = await this.hasher.verify(user?.passwordHash ?? null, password);

    if (user === null || !matches) {
      await this.recordFailedLoginAttempt(normalised);
      if (user !== null) {
        user.recordFailedLogin(
          this.clock,
          this.config.authLoginMaxFailed,
          this.config.authLockSeconds,
        );
        await this.users.save(user);
      }

      throw new AuthenticationError(
        'INVALID_CREDENTIALS',
        'Invalid email or password',
      );
    }

    user.assertCanLogin(this.clock.now());
    const profile = await this.settingsReader.profileForUser(user);
    this.policy.assertPasswordLoginAllowed(profile);
    this.policy.assertLoginNetwork(profile, meta.ip);
    user.recordSuccessfulLogin(this.clock);
    await this.users.save(user);
    await this.redis.del(this.loginAttemptsKey(normalised));
    return this.openSession(user, meta, profile);
  }

  async activateWorkspace(
    actor: Actor,
    workspaceId: string,
  ): Promise<AuthenticatedResult> {
    const user = await this.requireUserById(actor.userId);
    const workspace = await this.workspaces.findById(workspaceId);
    const organization =
      user.organizationId !== null
        ? await this.organizations.findById(user.organizationId)
        : null;

    if (
      workspace === null ||
      organization === null ||
      workspace.organizationId !== organization.id
    ) {
      throw new NotFoundError('Workspace', workspaceId);
    }

    user.setLastWorkspaceId(workspace.id, this.clock);
    await this.users.save(user);

    const session = await this.sessions.findById(actor.sessionId);
    if (session === null) {
      throw new AuthenticationError('UNAUTHENTICATED', 'Session is no longer valid');
    }

    session.assertUsable(this.clock.now());
    const nextRefresh = session.rotateRefresh(
      this.clock.now(),
      this.config.authRefreshTtlSeconds,
    );
    await this.sessions.save(session);
    await this.sessionCache.put(session.id, user.id);

    return this.issueTokens(user, session.id, nextRefresh);
  }

  async refresh(refreshToken: string): Promise<AuthenticatedResult> {
    const session = await this.sessions.findByRefreshHash(hashToken(refreshToken));

    if (session === null) {
      throw new AuthenticationError('UNAUTHENTICATED', 'Invalid refresh token');
    }

    session.assertUsable(this.clock.now());
    const user = await this.requireUserById(session.userId);
    user.assertCanLogin(this.clock.now());

    const nextRefresh = session.rotateRefresh(
      this.clock.now(),
      this.config.authRefreshTtlSeconds,
    );
    await this.sessions.save(session);
    await this.sessionCache.put(session.id, user.id);

    return this.issueTokens(user, session.id, nextRefresh);
  }

  async logout(actor: Actor): Promise<void> {
    const session = await this.sessions.findById(actor.sessionId);

    if (session !== null) {
      session.revoke(this.clock.now());
      await this.sessions.save(session);
    }

    await this.sessionCache.drop(actor.sessionId);
  }

  async logoutAll(actor: Actor): Promise<void> {
    const open = await this.sessions.listByUser(actor.userId);

    for (const session of open) {
      session.revoke(this.clock.now());
      await this.sessions.save(session);
      await this.sessionCache.drop(session.id);
    }
  }

  async forgotPassword(email: string): Promise<void> {
    const user = await this.users.findByEmail(User.assertEmail(email));

    if (user === null || !user.isEmailVerified) {
      return;
    }

    await this.issueAndSend(user, 'password_reset');
  }

  async resetPassword(
    email: string,
    code: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.requireUserByEmail(email);
    const profile = await this.settingsReader.profileForUser(user);
    this.policy.assertPassword(profile, newPassword);
    const otp = await this.requireOtp(user.id, 'password_reset');
    otp.assertMatch(code, this.config.authOtpPepper, this.clock.now());
    otp.consume(this.clock.now());
    user.replacePasswordHash(await this.hasher.hash(newPassword), this.clock);
    await this.otps.save(otp);
    await this.users.save(user);
    await this.revokeEverySession(user.id);
  }

  async changePassword(
    actor: Actor,
    currentPassword: string,
    newPassword: string,
  ): Promise<User> {
    const user = await this.requireUserById(actor.userId);
    const profile = await this.settingsReader.profileForUser(user);
    this.policy.assertPassword(profile, newPassword);
    const matches = await this.hasher.verify(user.passwordHash, currentPassword);

    if (!matches) {
      throw new AuthenticationError(
        'INVALID_CREDENTIALS',
        'Current password is wrong',
      );
    }

    user.replacePasswordHash(await this.hasher.hash(newPassword), this.clock);
    await this.users.save(user);

    const open = await this.sessions.listByUser(user.id);
    for (const session of open) {
      if (session.id === actor.sessionId) {
        continue;
      }

      session.revoke(this.clock.now());
      await this.sessions.save(session);
      await this.sessionCache.drop(session.id);
    }

    return user;
  }

  async getMe(actor: Actor): Promise<{
    user: User;
    organization: Organization | null;
    workspace: Workspace | null;
    onboarding: OnboardingStep;
    summary: RoleSummary;
  }> {
    const user = await this.requireUserById(actor.userId);
    const context = await this.loadOnboarding(user);
    const summary = await this.roles.summariseForUser(user);
    return { user, ...context, summary };
  }

  async updateProfile(
    actor: Actor,
    input: {
      firstName?: string;
      lastName?: string;
      phone?: string | null;
      timezone?: string;
      locale?: string;
    },
  ): Promise<User> {
    const user = await this.requireUserById(actor.userId);
    const before = user.version;
    user.applyProfile(input, this.clock);

    if (user.version !== before) {
      await this.users.save(user);
    }

    return user;
  }

  async issueSessionForUser(
    user: User,
    meta: { userAgent?: string; ip?: string },
  ): Promise<AuthenticatedResult> {
    return this.openSession(user, meta);
  }

  async listSessions(actor: Actor): Promise<Session[]> {
    return this.sessions.listByUser(actor.userId);
  }

  async revokeSession(actor: Actor, sessionId: string): Promise<void> {
    const session = await this.sessions.findById(sessionId);

    if (session === null || session.userId !== actor.userId) {
      throw new NotFoundError('Session', sessionId);
    }

    session.revoke(this.clock.now());
    await this.sessions.save(session);
    await this.sessionCache.drop(session.id);
  }

  async resolveAccessToken(token: string): Promise<Actor> {
    const claims = await this.tokens.verify(token);
    const cachedUserId = await this.sessionCache.getUserId(claims.sessionId);

    if (cachedUserId !== null) {
      if (cachedUserId !== claims.userId) {
        throw new AuthenticationError('UNAUTHENTICATED', 'Session is no longer valid');
      }

      return {
        userId: claims.userId,
        organizationId: claims.organizationId,
        workspaceId: claims.workspaceId,
        roleIds: claims.roleIds,
        isSuper: claims.isSuper,
        isOrgAdmin: claims.isOrgAdmin,
        canInvite: claims.canInvite,
        sessionId: claims.sessionId,
      };
    }

    const session = await this.sessions.findById(claims.sessionId);

    if (session === null) {
      throw new AuthenticationError('UNAUTHENTICATED', 'Session is no longer valid');
    }

    session.assertUsable(this.clock.now());

    if (session.userId !== claims.userId) {
      throw new AuthenticationError('UNAUTHENTICATED', 'Session is no longer valid');
    }

    const user = await this.users.findById(session.userId);
    const profile = user !== null ? await this.settingsReader.profileForUser(user) : null;
    this.policy.assertSessionIdle(profile, session, this.clock.now());
    session.touch(this.clock.now());
    await this.sessions.save(session);

    await this.sessionCache.put(session.id, session.userId);

    return {
      userId: claims.userId,
      organizationId: claims.organizationId,
      workspaceId: claims.workspaceId,
      roleIds: claims.roleIds,
      isSuper: claims.isSuper,
      isOrgAdmin: claims.isOrgAdmin,
      canInvite: claims.canInvite,
      sessionId: claims.sessionId,
    };
  }

  private async openSession(
    user: User,
    meta: { userAgent?: string; ip?: string },
    profileHint?: Awaited<ReturnType<WorkspaceSettingsReader['profileForUser']>>,
  ): Promise<AuthenticatedResult> {
    const profile = profileHint ?? (await this.settingsReader.profileForUser(user));
    this.policy.assertLoginNetwork(profile, meta.ip);
    const summary = await this.roles.summariseForUser(user);
    this.policy.assertMfaPolicy(profile, summary);
    await this.policy.trimConcurrentSessions(user.id, profile, this.clock.now());

    const { session, refreshToken } = Session.open(
      {
        userId: user.id,
        userAgent: meta.userAgent,
        ip: meta.ip,
        ttlSeconds: this.config.authRefreshTtlSeconds,
      },
      this.clock,
    );

    await this.sessions.save(session);
    await this.sessionCache.put(session.id, user.id);
    await this.publishDomainEvent('auth.signed_in', user.id, {
      userId: user.id,
      sessionId: session.id,
    });
    return this.issueTokens(user, session.id, refreshToken);
  }

  private async issueTokens(
    user: User,
    sessionId: string,
    refreshToken: string,
  ): Promise<AuthenticatedResult> {
    const context = await this.loadOnboarding(user);
    const summary = await this.roles.summariseForUser(user);
    const accessToken = await this.tokens.sign({
      userId: user.id,
      organizationId: context.organization?.id ?? null,
      workspaceId: context.workspace?.id ?? null,
      roleIds: summary.roleIds,
      isSuper: summary.isSuper,
      isOrgAdmin: summary.isOrgAdmin,
      canInvite: summary.canInvite,
      sessionId,
    });

    return {
      tokens: {
        accessToken,
        refreshToken,
        expiresIn: this.config.jwtAccessTtlSeconds,
        tokenType: 'Bearer',
      },
      user,
      organization: context.organization,
      workspace: context.workspace,
      onboarding: context.onboarding,
      roleIds: summary.roleIds,
      isSuper: summary.isSuper,
      isOrgAdmin: summary.isOrgAdmin,
      canInvite: summary.canInvite,
    };
  }

  private async loadOnboarding(user: User): Promise<{
    organization: Organization | null;
    workspace: Workspace | null;
    onboarding: OnboardingStep;
  }> {
    const organization =
      user.organizationId !== null
        ? await this.organizations.findById(user.organizationId)
        : await this.organizations.findByOwnerUserId(user.id);

    if (organization === null) {
      return { organization: null, workspace: null, onboarding: 'organization' };
    }

    const preferred =
      user.lastWorkspaceId !== null
        ? await this.workspaces.findById(user.lastWorkspaceId)
        : null;
    const workspace =
      preferred !== null && preferred.organizationId === organization.id
        ? preferred
        : await this.workspaces.findFirstInOrganization(organization.id);

    return {
      organization,
      workspace,
      onboarding: workspace === null ? 'workspace' : 'complete',
    };
  }

  private async issueAndSend(
    user: User,
    purpose: 'email_verify' | 'password_reset',
  ): Promise<void> {
    const latest = await this.otps.findLatest(user.id, purpose);

    if (
      latest !== null &&
      latest.isResendBlocked(this.clock.now(), this.config.authOtpResendSeconds)
    ) {
      throw new RateLimitError(
        'OTP_COOLDOWN',
        'Wait before requesting another code',
      );
    }

    if ((await this.redis.get(this.otpCooldownKey(purpose, user.id))) !== null) {
      throw new RateLimitError(
        'OTP_COOLDOWN',
        'Wait before requesting another code',
      );
    }

    const { otp, code } = AuthOtp.issue(
      {
        userId: user.id,
        purpose,
        ttlSeconds: this.config.authOtpTtlSeconds,
        pepper: this.config.authOtpPepper,
      },
      this.clock,
    );

    await this.otps.save(otp);
    await this.redis.set(
      this.otpCooldownKey(purpose, user.id),
      '1',
      this.config.authOtpResendSeconds,
    );
    await this.sendOtpEmail(user.email, code, purpose);
  }

  private async sendOtpEmail(
    to: string,
    code: string,
    purpose: 'email_verify' | 'password_reset',
  ): Promise<void> {
    const subject =
      purpose === 'email_verify'
        ? 'Your Zinx verification code'
        : 'Your Zinx password reset code';

    try {
      await this.mailer.send({
        to,
        subject,
        text: `Your code is ${code}. It expires in ${Math.floor(this.config.authOtpTtlSeconds / 60)} minutes.`,
      });
    } catch (error) {
      if (error instanceof ExternalServiceError) {
        throw error;
      }

      this.logger.error(
        { err: error instanceof Error ? error.message : String(error), to },
        'mail send failed',
      );
      throw new ExternalServiceError('MAIL_FAILED', 'Could not send email');
    }
  }

  private loginAttemptsKey(email: string): string {
    return `znx:login:${email}`;
  }

  private otpCooldownKey(purpose: string, userId: string): string {
    return `znx:otp:${purpose}:${userId}`;
  }

  private async assertLoginNotRateLimited(email: string): Promise<void> {
    const raw = await this.redis.get(this.loginAttemptsKey(email));
    if (raw === null) {
      return;
    }

    const attempts = Number.parseInt(raw, 10);
    if (attempts >= this.config.authLoginMaxFailed) {
      throw new RateLimitError(
        'LOGIN_RATE_LIMIT',
        'Too many sign-in attempts. Try again later',
      );
    }
  }

  private async recordFailedLoginAttempt(email: string): Promise<void> {
    await this.redis.incr(this.loginAttemptsKey(email), this.config.authLockSeconds);
  }

  private async publishDomainEvent(
    type: string,
    key: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const at = new Date().toISOString();
    try {
      await this.database.transaction(async (manager) => {
        await this.outbox.enqueue(
          {
            query: (text, params) =>
              manager.query(text, params === undefined ? undefined : [...params]),
          },
          new OutboxMessageBuilder()
            .topic(Topics.domain)
            .key(key)
            .payload({ type, at, ...payload })
            .build(),
        );
      });
      await this.outbox.flush();
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), type },
        'domain event outbox skipped',
      );
    }
  }

  private async revokeEverySession(userId: string): Promise<void> {
    const open = await this.sessions.listByUser(userId);

    for (const session of open) {
      await this.sessionCache.drop(session.id);
    }

    await this.sessions.revokeAllForUser(userId, this.clock.now());
  }

  private async requireUserByEmail(email: string): Promise<User> {
    const user = await this.users.findByEmail(User.assertEmail(email));

    if (user === null) {
      throw new AuthenticationError('INVALID_OTP', 'Invalid or expired code');
    }

    return user;
  }

  private async requireUserById(id: string): Promise<User> {
    const user = await this.users.findById(id);

    if (user === null) {
      throw new NotFoundError('User', id);
    }

    return user;
  }

  private async requireOtp(
    userId: string,
    purpose: 'email_verify' | 'password_reset',
  ): Promise<AuthOtp> {
    const otp = await this.otps.findLatest(userId, purpose);

    if (otp === null) {
      throw new AuthenticationError('INVALID_OTP', 'Invalid or expired code');
    }

    return otp;
  }
}
