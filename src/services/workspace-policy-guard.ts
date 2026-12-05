import { AuthenticationError } from '../errors/authentication-error.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { Session } from '../entities/session.js';
import type { User } from '../entities/user.js';
import type { SessionRepository } from '../repositories/session.repository.js';
import type { SessionCache } from './session-cache.js';
import type { RoleSummary } from '../repositories/role.repository.js';
import type {
  PasswordPolicy,
  SettingsProfile,
} from './workspace-settings.types.js';
export function assertPasswordMeetsPolicy(password: string, policy: PasswordPolicy): void {
  if (password.length < policy.minLength || password.length > 128) {
    throw new ValidationError({
      password: `Password must be between ${policy.minLength} and 128 characters`,
    });
  }
  if (policy.requireUppercase && !/[A-Z]/.test(password)) {
    throw new ValidationError({ password: 'Password must include an upper case letter' });
  }
  if (policy.requireLowercase && !/[a-z]/.test(password)) {
    throw new ValidationError({ password: 'Password must include a lower case letter' });
  }
  if (policy.requireNumber && !/[0-9]/.test(password)) {
    throw new ValidationError({ password: 'Password must include a number' });
  }
  if (policy.requireSymbol && !/[^A-Za-z0-9]/.test(password)) {
    throw new ValidationError({ password: 'Password must include a symbol' });
  }
}

export function assertEmailDomainAllowed(email: string, allowlist: readonly string[]): void {
  if (allowlist.length === 0) {
    return;
  }
  const domain = email.split('@')[1]?.trim().toLowerCase();
  if (domain === undefined || domain.length === 0) {
    throw new ValidationError({ email: 'Invalid email address' });
  }
  const allowed = allowlist.map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(domain)) {
    throw new ValidationError({
      email: `Email domain must be one of: ${allowed.join(', ')}`,
    });
  }
}

export function ipMatchesAllowlist(ip: string | undefined, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) {
    return true;
  }
  if (ip === undefined || ip.length === 0) {
    return false;
  }
  return allowlist.some((entry) => {
    const rule = entry.trim();
    if (rule.length === 0) return false;
    if (rule.endsWith('*')) {
      return ip.startsWith(rule.slice(0, -1));
    }
    return ip === rule;
  });
}

export class WorkspacePolicyGuard {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly sessionCache: SessionCache,
  ) {}

  assertPassword(profile: SettingsProfile | null, password: string): void {
    if (profile === null) {
      return;
    }
    assertPasswordMeetsPolicy(password, profile.security.passwordPolicy);
  }

  assertInviteEmail(profile: SettingsProfile | null, email: string): void {
    if (profile === null) {
      return;
    }
    assertEmailDomainAllowed(email, profile.security.emailDomainAllowlist);
  }

  assertPasswordLoginAllowed(profile: SettingsProfile | null): void {
    if (profile === null || profile.security.allowPasswordLogin) {
      return;
    }
    throw new AuthenticationError(
      'PASSWORD_LOGIN_DISABLED',
      'This organization requires SSO sign-in',
    );
  }

  assertLoginNetwork(profile: SettingsProfile | null, ip: string | undefined): void {
    if (profile === null) {
      return;
    }
    if (!ipMatchesAllowlist(ip, profile.security.ipAllowlist)) {
      throw new AuthorizationError('FORBIDDEN', 'Sign-in is not allowed from this network', {
        ip,
      });
    }
  }

  assertSessionIdle(profile: SettingsProfile | null, session: Session, now: Date): void {
    if (profile === null) {
      return;
    }
    const idleMs = profile.security.sessionPolicy.idleTimeoutMinutes * 60_000;
    const absoluteMs = profile.security.sessionPolicy.absoluteTimeoutHours * 3_600_000;
    const idleFor = now.getTime() - session.lastSeenAt.getTime();
    const age = now.getTime() - session.createdAt.getTime();
    if (idleFor > idleMs) {
      throw new AuthenticationError('SESSION_IDLE', 'Session expired due to inactivity');
    }
    if (age > absoluteMs) {
      throw new AuthenticationError('SESSION_EXPIRED', 'Session reached maximum lifetime');
    }
  }

  async trimConcurrentSessions(
    userId: string,
    profile: SettingsProfile | null,
    now: Date,
  ): Promise<void> {
    if (profile === null) {
      return;
    }
    const max = profile.security.sessionPolicy.maxConcurrentSessions;
    const open = (await this.sessions.listByUser(userId)).filter(
      (session) => !session.isRevoked && session.expiresAt > now,
    );
    if (open.length < max) {
      return;
    }
    const sorted = [...open].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const revokeCount = open.length - max + 1;
    for (let index = 0; index < revokeCount; index += 1) {
      const session = sorted[index];
      if (session === undefined) break;
      session.revoke(now);
      await this.sessions.save(session);
      await this.sessionCache.drop(session.id);
    }
  }

  assertMfaPolicy(profile: SettingsProfile | null, summary: RoleSummary): void {
    if (profile === null || summary.isSuper) {
      return;
    }
    const admin = summary.isOrgAdmin;
    const required =
      profile.security.requireMfa || (admin && profile.security.requireMfaForAdmins);
    if (!required) {
      return;
    }
    // MFA enrollment is not wired yet — block with a clear message instead of silently ignoring policy.
    throw new AuthenticationError(
      'MFA_REQUIRED',
      'Multi-factor authentication is required for this workspace. Enrollment will be available in a follow-up release.',
    );
  }
}
