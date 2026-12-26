import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';

import type { Logger } from '../../common/logger.js';
import type { AppConfig } from '../../config/app-config.js';
import { AppError } from '../../errors/app-error.js';
import { AuthenticationError } from '../../errors/authentication-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { ExternalServiceError } from '../../errors/external-service-error.js';
import { RateLimitError } from '../../errors/rate-limit-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { Argon2PasswordHasher } from '../../security/argon2-password-hasher.js';
import { escapeHtml, hashToken, randomToken } from '../common.js';
import { SENSITIVE_MAIL_CATEGORY, type MailOutbox } from '../infra/mail-outbox.js';

export const CANDIDATE_AUDIENCE = 'zinx-candidate';
export const CANDIDATE_HEADER = 'x-candidate-authorization';
const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_DAYS = 30;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export type CandidateAccount = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  emailVerified: boolean;
  hasPassword: boolean;
  providers: string[];
  createdAt: string;
};

export type CandidateSession = { accessToken: string; refreshToken: string; expiresIn: number; account: CandidateAccount };

declare module 'express-serve-static-core' {
  interface Request {
    candidate?: { accountId: string; email: string };
  }
}

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

type AccountRow = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string | null;
  googleSub: string | null;
  linkedinSub: string | null;
  emailVerifiedAt: string | null;
  failedLogins: number;
  lockedUntil: string | null;
  createdAt: string;
};

const ACCOUNT_SELECT = `SELECT id, email, first_name AS "firstName", last_name AS "lastName", password_hash AS "passwordHash",
  google_sub AS "googleSub", linkedin_sub AS "linkedinSub", email_verified_at AS "emailVerifiedAt", failed_logins AS "failedLogins",
  locked_until AS "lockedUntil", created_at AS "createdAt" FROM ats_candidate_accounts`;

function publicAccount(row: AccountRow): CandidateAccount {
  return {
    id: row.id,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    emailVerified: row.emailVerifiedAt !== null,
    hasPassword: row.passwordHash !== null,
    providers: [row.passwordHash ? 'password' : null, row.googleSub ? 'google' : null, row.linkedinSub ? 'linkedin' : null].filter(
      (p): p is string => p !== null,
    ),
    createdAt: row.createdAt,
  };
}

function passwordProblems(password: string): string | null {
  if (password.length < 8) return 'Use at least 8 characters';
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) return 'Use a mix of letters and numbers';
  return null;
}

export class CandidateAuthService {
  private readonly secret: Uint8Array;
  private readonly hasher: Argon2PasswordHasher;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly outbox: MailOutbox,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly accountDeleter?: (accountId: string) => Promise<unknown>,
  ) {
    const raw = process.env.CANDIDATE_JWT_SECRET?.trim() || `${config.jwtAccessSecret}:candidate-portal`;
    this.secret = new TextEncoder().encode(raw);
    this.hasher = new Argon2PasswordHasher(logger);
  }

  get providers() {
    return {
      google: Boolean(process.env.GOOGLE_CLIENT_ID?.trim()),
      googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() || null,
      linkedin: Boolean(process.env.LINKEDIN_CLIENT_ID?.trim() && process.env.LINKEDIN_CLIENT_SECRET?.trim()),
      linkedinClientId: process.env.LINKEDIN_CLIENT_ID?.trim() || null,
      linkedinRedirectUri: process.env.LINKEDIN_REDIRECT_URI?.trim() || `${this.config.frontendUrl}/careers/auth/linkedin`,
    };
  }

  // --- Middleware -------------------------------------------------------------

  /** Attaches `req.candidate` when a valid candidate token is present; never rejects. */
  readonly optional = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const token = this.tokenFrom(req);
    if (token) {
      try {
        req.candidate = await this.verify(token);
      } catch {
        req.candidate = undefined;
      }
    }
    next();
  };

  readonly required = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const token = this.tokenFrom(req);
    if (!token) {
      next(new AuthenticationError('CANDIDATE_UNAUTHENTICATED', 'Sign in to continue'));
      return;
    }
    try {
      req.candidate = await this.verify(token);
      next();
    } catch (error) {
      next(error);
    }
  };

  private tokenFrom(req: Request): string | null {
    const header = req.get(CANDIDATE_HEADER);
    if (!header) return null;
    const [scheme, token] = header.split(' ');
    return scheme === 'Bearer' && token ? token : null;
  }

  async verify(token: string): Promise<{ accountId: string; email: string }> {
    try {
      const { payload } = await jwtVerify(token, this.secret, { audience: CANDIDATE_AUDIENCE });
      if (typeof payload.sub !== 'string') throw new Error('missing subject');
      return { accountId: payload.sub, email: String(payload.email ?? '') };
    } catch {
      throw new AuthenticationError('CANDIDATE_TOKEN_INVALID', 'Your session has expired. Please sign in again.');
    }
  }

  // --- Sessions ---------------------------------------------------------------

  private async issue(tx: SqlExecutor, row: AccountRow, userAgent: string | null): Promise<CandidateSession> {
    const refreshToken = randomToken();
    await tx.query(
      `INSERT INTO ats_candidate_sessions (id, account_id, refresh_token_hash, user_agent, expires_at)
       VALUES ($1,$2,$3,$4, now() + make_interval(days => $5))`,
      [randomUUID(), row.id, hashToken(refreshToken), userAgent?.slice(0, 300) ?? null, REFRESH_TTL_DAYS],
    );
    await tx.query(`UPDATE ats_candidate_accounts SET last_login_at = now(), failed_logins = 0, locked_until = NULL WHERE id = $1`, [row.id]);
    const accessToken = await new SignJWT({ email: row.email, name: `${row.firstName} ${row.lastName}`.trim() })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(row.id)
      .setAudience(CANDIDATE_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TTL_SECONDS}s`)
      .sign(this.secret);
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SECONDS, account: publicAccount(row) };
  }

  private async byEmail(tx: SqlExecutor, email: string): Promise<AccountRow | null> {
    const rows = await tx.query<AccountRow>(`${ACCOUNT_SELECT} WHERE lower(email) = lower($1) AND deleted_at IS NULL`, [email]);
    return rows[0] ?? null;
  }

  private async byId(tx: SqlExecutor, id: string): Promise<AccountRow | null> {
    const rows = await tx.query<AccountRow>(`${ACCOUNT_SELECT} WHERE id = $1 AND deleted_at IS NULL`, [id]);
    return rows[0] ?? null;
  }

  private async createAccount(
    tx: SqlExecutor,
    input: { email: string; firstName: string; lastName: string; passwordHash?: string | null; googleSub?: string | null; linkedinSub?: string | null; verified: boolean; photoUrl?: string | null },
  ): Promise<AccountRow> {
    const id = randomUUID();
    try {
      await tx.query(
        `INSERT INTO ats_candidate_accounts (id, email, password_hash, google_sub, linkedin_sub, first_name, last_name, email_verified_at)
         VALUES ($1, lower($2), $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() ELSE NULL END)`,
        [id, input.email, input.passwordHash ?? null, input.googleSub ?? null, input.linkedinSub ?? null, input.firstName, input.lastName, input.verified],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new ConflictError('CANDIDATE_EXISTS', 'An account with this email already exists. Sign in instead.');
      throw error;
    }
    await tx.query(
      `INSERT INTO ats_candidate_profiles (account_id, photo_url) VALUES ($1, $2) ON CONFLICT (account_id) DO NOTHING`,
      [id, input.photoUrl ?? null],
    );
    await this.linkExistingCandidates(tx, id, input.email);
    const row = await this.byId(tx, id);
    if (!row) throw new AppError('CANDIDATE_CREATE_FAILED', 'Could not create account', 500);
    return row;
  }

  /** Recruiter-added candidate records with the same email become visible in the new portal account. */
  private async linkExistingCandidates(tx: SqlExecutor, accountId: string, email: string): Promise<void> {
    await tx.query(`UPDATE ats_candidates SET account_id = $1 WHERE lower(email) = lower($2) AND account_id IS NULL AND deleted_at IS NULL`, [accountId, email]);
    await tx.query(
      `UPDATE ats_applications a SET account_id = $1 FROM ats_candidates c
        WHERE c.id = a.candidate_id AND c.account_id = $1 AND a.account_id IS NULL`,
      [accountId],
    );
  }

  async register(body: { email: string; password: string; firstName: string; lastName: string }, userAgent: string | null): Promise<CandidateSession> {
    const problem = passwordProblems(body.password);
    if (problem) throw new ValidationError({ password: problem });
    const passwordHash = await this.hasher.hash(body.password);
    const session = await this.sql.run(async (tx) => {
      const existing = await this.byEmail(tx, body.email);
      if (existing) {
        if (existing.passwordHash) throw new ConflictError('CANDIDATE_EXISTS', 'An account with this email already exists. Sign in instead.');
        throw new ConflictError('CANDIDATE_EXISTS_SOCIAL', 'This email is registered with Google or LinkedIn. Use that option, or reset your password to add one.');
      }
      const row = await this.createAccount(tx, { ...body, passwordHash, verified: false });
      await this.sendVerification(tx, row);
      return this.issue(tx, row, userAgent);
    });
    return session;
  }

  async login(body: { email: string; password: string }, userAgent: string | null): Promise<CandidateSession> {
    const row = await this.sql.run((tx) => this.byEmail(tx, body.email));
    if (row?.lockedUntil && new Date(row.lockedUntil) > new Date()) {
      throw new RateLimitError('CANDIDATE_LOCKED', 'Too many attempts. Try again in a few minutes or reset your password.');
    }
    const ok = await this.hasher.verify(row?.passwordHash ?? null, body.password);
    if (!row || !ok) {
      if (row) {
        await this.sql.run((tx) =>
          tx.query(
            `UPDATE ats_candidate_accounts SET failed_logins = failed_logins + 1,
                    locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
              WHERE id = $1`,
            [row.id, MAX_FAILED, LOCK_MINUTES],
          ),
        );
      }
      throw new AuthenticationError('CANDIDATE_BAD_CREDENTIALS', 'Email or password is incorrect');
    }
    return this.sql.run((tx) => this.issue(tx, row, userAgent));
  }

  async refresh(refreshToken: string, userAgent: string | null): Promise<CandidateSession> {
    return this.sql.run(async (tx) => {
      const rows = await tx.query<{ id: string; accountId: string }>(
        `SELECT id, account_id AS "accountId" FROM ats_candidate_sessions
          WHERE refresh_token_hash = $1 AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`,
        [hashToken(refreshToken)],
      );
      const session = rows[0];
      if (!session) throw new AuthenticationError('CANDIDATE_REFRESH_INVALID', 'Your session has expired. Please sign in again.');
      await tx.query(`UPDATE ats_candidate_sessions SET revoked_at = now() WHERE id = $1`, [session.id]);
      const row = await this.byId(tx, session.accountId);
      if (!row) throw new AuthenticationError('CANDIDATE_REFRESH_INVALID', 'Account not found');
      return this.issue(tx, row, userAgent);
    });
  }

  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    await this.sql.run((tx) => tx.query(`UPDATE ats_candidate_sessions SET revoked_at = now() WHERE refresh_token_hash = $1`, [hashToken(refreshToken)]));
  }

  async me(accountId: string): Promise<CandidateAccount> {
    const row = await this.sql.read((tx) => this.byId(tx, accountId));
    if (!row) throw new AuthenticationError('CANDIDATE_UNAUTHENTICATED', 'Account not found');
    return publicAccount(row);
  }

  // --- Social sign-in -----------------------------------------------------------

  private async socialSignIn(
    provider: 'google' | 'linkedin',
    identity: { sub: string; email: string; emailVerified: boolean; firstName: string; lastName: string; photoUrl: string | null },
    userAgent: string | null,
  ): Promise<CandidateSession> {
    const column = provider === 'google' ? 'google_sub' : 'linkedin_sub';
    return this.sql.run(async (tx) => {
      const bySub = await tx.query<AccountRow>(`${ACCOUNT_SELECT} WHERE ${column} = $1 AND deleted_at IS NULL`, [identity.sub]);
      if (bySub[0]) return this.issue(tx, bySub[0], userAgent);
      const existing = await this.byEmail(tx, identity.email);
      if (existing) {
        if (!identity.emailVerified) {
          throw new ConflictError('CANDIDATE_LINK_UNVERIFIED', 'Sign in with your password first, then connect this provider from your account settings.');
        }
        await tx.query(`UPDATE ats_candidate_accounts SET ${column} = $2, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`, [
          existing.id,
          identity.sub,
        ]);
        const linked = await this.byId(tx, existing.id);
        return this.issue(tx, linked ?? existing, userAgent);
      }
      const row = await this.createAccount(tx, {
        email: identity.email,
        firstName: identity.firstName || identity.email.split('@')[0] || 'Candidate',
        lastName: identity.lastName,
        googleSub: provider === 'google' ? identity.sub : null,
        linkedinSub: provider === 'linkedin' ? identity.sub : null,
        verified: identity.emailVerified,
        photoUrl: identity.photoUrl,
      });
      return this.issue(tx, row, userAgent);
    });
  }

  async google(credential: string, userAgent: string | null): Promise<CandidateSession> {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
    if (!clientId) throw new AppError('GOOGLE_NOT_CONFIGURED', 'Google sign-in is not configured on this server', 501);
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(credential, GOOGLE_JWKS, { audience: clientId, issuer: ['https://accounts.google.com', 'accounts.google.com'] }));
    } catch (error) {
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'google credential rejected');
      throw new AuthenticationError('GOOGLE_TOKEN_INVALID', 'Google sign-in failed. Please try again.');
    }
    const email = typeof payload.email === 'string' ? payload.email : null;
    if (!email || typeof payload.sub !== 'string') throw new AuthenticationError('GOOGLE_TOKEN_INVALID', 'Google did not share an email address');
    return this.socialSignIn(
      'google',
      {
        sub: payload.sub,
        email,
        emailVerified: payload.email_verified === true,
        firstName: String(payload.given_name ?? ''),
        lastName: String(payload.family_name ?? ''),
        photoUrl: typeof payload.picture === 'string' ? payload.picture : null,
      },
      userAgent,
    );
  }

  async linkedin(code: string, redirectUri: string | undefined, userAgent: string | null): Promise<CandidateSession> {
    const { linkedin, linkedinClientId, linkedinRedirectUri } = this.providers;
    const secret = process.env.LINKEDIN_CLIENT_SECRET?.trim();
    if (!linkedin || !linkedinClientId || !secret) throw new AppError('LINKEDIN_NOT_CONFIGURED', 'LinkedIn sign-in is not configured on this server', 501);
    const tokenResponse = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri ?? linkedinRedirectUri,
        client_id: linkedinClientId,
        client_secret: secret,
      }),
    }).catch(() => null);
    if (!tokenResponse?.ok) throw new ExternalServiceError('LINKEDIN_EXCHANGE_FAILED', 'LinkedIn sign-in failed. Please try again.');
    const token = (await tokenResponse.json()) as { access_token?: string };
    const info = await fetch('https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${token.access_token ?? ''}` } }).catch(() => null);
    if (!info?.ok) throw new ExternalServiceError('LINKEDIN_PROFILE_FAILED', 'Could not read your LinkedIn profile');
    const profile = (await info.json()) as { sub?: string; email?: string; email_verified?: boolean; given_name?: string; family_name?: string; picture?: string };
    if (!profile.sub || !profile.email) throw new AuthenticationError('LINKEDIN_NO_EMAIL', 'LinkedIn did not share an email address');
    return this.socialSignIn(
      'linkedin',
      {
        sub: profile.sub,
        email: profile.email,
        emailVerified: profile.email_verified !== false,
        firstName: profile.given_name ?? '',
        lastName: profile.family_name ?? '',
        photoUrl: profile.picture ?? null,
      },
      userAgent,
    );
  }

  // --- Email verification & password reset -------------------------------------

  private async createToken(tx: SqlExecutor, accountId: string, purpose: 'verify_email' | 'password_reset', hours: number): Promise<string> {
    const token = randomToken();
    await tx.query(`UPDATE ats_candidate_tokens SET used_at = now() WHERE account_id = $1 AND purpose = $2 AND used_at IS NULL`, [accountId, purpose]);
    await tx.query(
      `INSERT INTO ats_candidate_tokens (id, account_id, purpose, token_hash, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(hours => $5))`,
      [randomUUID(), accountId, purpose, hashToken(token), hours],
    );
    return token;
  }

  private async consumeToken(tx: SqlExecutor, token: string, purpose: 'verify_email' | 'password_reset'): Promise<string> {
    const rows = await tx.query<{ id: string; accountId: string }>(
      `SELECT id, account_id AS "accountId" FROM ats_candidate_tokens
        WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now() FOR UPDATE`,
      [hashToken(token), purpose],
    );
    if (!rows[0]) throw new ValidationError({ token: 'This link is invalid or has expired' });
    await tx.query(`UPDATE ats_candidate_tokens SET used_at = now() WHERE id = $1`, [rows[0].id]);
    return rows[0].accountId;
  }

  private async mail(tx: SqlExecutor, to: string, subject: string, text: string, actionUrl: string, actionLabel: string): Promise<void> {
    const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.6;color:#111">
      <p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>
      <p><a href="${escapeHtml(actionUrl)}" style="display:inline-block;background:#111;color:#fff;padding:10px 16px;text-decoration:none">${escapeHtml(actionLabel)}</a></p>
      <p style="color:#666;font-size:12px">If the button does not work, open: ${escapeHtml(actionUrl)}</p></div>`;
    await this.outbox.enqueue(tx, { to, subject, text: `${text}\n\n${actionLabel}: ${actionUrl}`, html, category: SENSITIVE_MAIL_CATEGORY, maxAttempts: 4 });
  }

  private async sendVerification(tx: SqlExecutor, row: AccountRow): Promise<void> {
    const token = await this.createToken(tx, row.id, 'verify_email', 72);
    await this.mail(tx, row.email, 'Confirm your email', `Hi ${row.firstName},\n\nPlease confirm your email address to finish setting up your candidate account.`, `${this.config.frontendUrl}/careers/auth/verify?token=${token}`, 'Confirm email');
  }

  async resendVerification(accountId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const row = await this.byId(tx, accountId);
      if (!row || row.emailVerifiedAt) return;
      await this.sendVerification(tx, row);
    });
  }

  async verifyEmail(token: string): Promise<{ ok: true }> {
    await this.sql.run(async (tx) => {
      const accountId = await this.consumeToken(tx, token, 'verify_email');
      await tx.query(`UPDATE ats_candidate_accounts SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`, [accountId]);
    });
    return { ok: true };
  }

  /** Always succeeds from the caller's view so account existence is not revealed. */
  async forgotPassword(email: string): Promise<{ ok: true }> {
    await this.sql.run(async (tx) => {
      const row = await this.byEmail(tx, email);
      if (!row) return;
      const token = await this.createToken(tx, row.id, 'password_reset', 2);
      await this.mail(tx, row.email, 'Reset your password', `Hi ${row.firstName},\n\nWe received a request to reset your password. This link expires in 2 hours.`, `${this.config.frontendUrl}/careers/auth/reset?token=${token}`, 'Reset password');
    });
    return { ok: true };
  }

  async resetPassword(token: string, password: string): Promise<{ ok: true }> {
    const problem = passwordProblems(password);
    if (problem) throw new ValidationError({ password: problem });
    const passwordHash = await this.hasher.hash(password);
    await this.sql.run(async (tx) => {
      const accountId = await this.consumeToken(tx, token, 'password_reset');
      await tx.query(
        `UPDATE ats_candidate_accounts SET password_hash = $2, failed_logins = 0, locked_until = NULL, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`,
        [accountId, passwordHash],
      );
      await tx.query(`UPDATE ats_candidate_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL`, [accountId]);
    });
    return { ok: true };
  }

  async changePassword(accountId: string, current: string | undefined, next: string): Promise<{ ok: true }> {
    const problem = passwordProblems(next);
    if (problem) throw new ValidationError({ password: problem });
    const row = await this.sql.read((tx) => this.byId(tx, accountId));
    if (!row) throw new AuthenticationError('CANDIDATE_UNAUTHENTICATED', 'Account not found');
    if (row.passwordHash && !(await this.hasher.verify(row.passwordHash, current ?? ''))) {
      throw new ValidationError({ currentPassword: 'Current password is incorrect' });
    }
    const passwordHash = await this.hasher.hash(next);
    await this.sql.run((tx) => tx.query(`UPDATE ats_candidate_accounts SET password_hash = $2, updated_at = now() WHERE id = $1`, [accountId, passwordHash]));
    return { ok: true };
  }

  /** GDPR-style self-service deletion: anonymises the account and detaches it from employer records. */
  async deleteAccount(accountId: string): Promise<{ ok: true }> {
    if (this.accountDeleter) {
      await this.accountDeleter(accountId);
      return { ok: true };
    }
    await this.sql.run(async (tx) => {
      await tx.query(`UPDATE ats_candidate_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL`, [accountId]);
      await tx.query(`UPDATE ats_applications SET status = 'withdrawn', withdrawn_at = COALESCE(withdrawn_at, now()), withdrawn_by = 'candidate' WHERE account_id = $1 AND status = 'active'`, [accountId]);
      await tx.query(`DELETE FROM ats_saved_jobs WHERE account_id = $1`, [accountId]);
      await tx.query(`DELETE FROM ats_job_alerts WHERE account_id = $1`, [accountId]);
      await tx.query(`UPDATE ats_resumes SET deleted_at = now() WHERE account_id = $1 AND candidate_id IS NULL`, [accountId]);
      await tx.query(
        `UPDATE ats_candidate_accounts SET deleted_at = now(), email = 'deleted+' || id || '@invalid', password_hash = NULL, google_sub = NULL, linkedin_sub = NULL,
                first_name = 'Deleted', last_name = 'user' WHERE id = $1`,
        [accountId],
      );
    });
    return { ok: true };
  }
}
