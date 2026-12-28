import type { Request, Response } from 'express';
import { z } from 'zod';

import {
  changePasswordBodySchema,
  emailBodySchema,
  emailOtpBodySchema,
  loginBodySchema,
  mfaChallengeBodySchema,
  mfaCodeBodySchema,
  mfaDisableBodySchema,
  mfaEnrollBodySchema,
  mfaLoginBodySchema,
  mfaPasswordBodySchema,
  refreshBodySchema,
  resetPasswordBodySchema,
  signupBodySchema,
  updateProfileBodySchema,
} from '../dtos/auth.schema.js';
import {
  AuthSessionResponseDto,
  MeResponseDto,
  SessionResponseDto,
  SignupResponseDto,
  UserResponseDto,
} from '../dtos/user-response.dto.js';
import type { AppConfig } from '../config/app-config.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { clearRefreshCookie, readRefreshToken, setRefreshCookie } from '../http/refresh-cookie.js';
import { zodDetails } from '../http/zod-details.js';
import { isMfaChallenge, type AuthService, type AuthenticatedResult } from '../services/auth.service.js';
import { BaseController } from './base.controller.js';

const uuidSchema = z.string().uuid();

export class AuthController extends BaseController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: AppConfig,
  ) {
    super();
  }

  signup = async (req: Request, res: Response): Promise<void> => {
    const parsed = signupBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const user = await this.authService.signup(parsed.data);
    this.created(res, new SignupResponseDto(user));
  };

  verifyEmail = async (req: Request, res: Response): Promise<void> => {
    const parsed = emailOtpBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const result = await this.authService.verifyEmail(
      parsed.data.email,
      parsed.data.otp,
      {
        userAgent: req.get('user-agent') ?? undefined,
        ip: req.ip,
      },
    );
    this.okSession(res, result);
  };

  resendVerification = async (req: Request, res: Response): Promise<void> => {
    const parsed = emailBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    await this.authService.resendVerification(parsed.data.email);
    this.accepted(res, { status: 'accepted' });
  };

  login = async (req: Request, res: Response): Promise<void> => {
    const parsed = loginBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const result = await this.authService.login(
      parsed.data.email,
      parsed.data.password,
      {
        userAgent: req.get('user-agent') ?? undefined,
        ip: req.ip,
      },
    );

    if (isMfaChallenge(result)) {
      this.ok(res, result);
      return;
    }
    this.okSession(res, result);
  };

  mfaLogin = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(mfaLoginBodySchema, req.body);
    const result = await this.authService.completeMfaLogin(body.challengeToken, body, this.meta(req));
    this.okSession(res, result, { usedRecoveryCode: result.usedRecoveryCode });
  };

  mfaEnrollStart = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(mfaChallengeBodySchema, req.body);
    this.ok(res, await this.authService.beginMfaEnrollment(body.challengeToken));
  };

  mfaEnrollFinish = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(mfaEnrollBodySchema, req.body);
    const result = await this.authService.completeMfaEnrollment(body.challengeToken, body.code, this.meta(req));
    this.okSession(res, result, { recoveryCodes: result.recoveryCodes });
  };

  mfaStatus = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.authService.mfaStatus(actorOf(req)));
  };

  mfaSetup = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(mfaPasswordBodySchema, req.body);
    this.ok(res, await this.authService.beginMfaSetup(actorOf(req), body.password));
  };

  mfaConfirm = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(mfaCodeBodySchema, req.body);
    this.ok(res, await this.authService.confirmMfaSetup(actorOf(req), body.code));
  };

  mfaDisable = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(mfaDisableBodySchema, req.body);
    await this.authService.disableMfa(actorOf(req), body);
    this.noContent(res);
  };

  mfaRecoveryCodes = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(mfaCodeBodySchema, req.body);
    this.ok(res, await this.authService.regenerateRecoveryCodes(actorOf(req), body.code));
  };

  mfaReset = async (req: Request, res: Response): Promise<void> => {
    const parsed = uuidSchema.safeParse(Array.isArray(req.params.userId) ? req.params.userId[0] : req.params.userId);
    if (!parsed.success) throw new ValidationError({ userId: 'Must be a UUID' });
    await this.authService.resetMfaForUser(actorOf(req), parsed.data);
    this.noContent(res);
  };

  private parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.output<T> {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    return parsed.data;
  }

  private meta(req: Request): { userAgent?: string; ip?: string } {
    return { userAgent: req.get('user-agent') ?? undefined, ip: req.ip };
  }

  refresh = async (req: Request, res: Response): Promise<void> => {
    const parsed = refreshBodySchema.safeParse(req.body ?? {});

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const refreshToken = readRefreshToken(req, parsed.data.refreshToken);
    if (!refreshToken) throw new AuthenticationError('REFRESH_TOKEN_REQUIRED', 'Refresh token is required');

    const result = await this.authService.refresh(refreshToken);
    this.okSession(res, result);
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    await this.authService.logout(actorOf(req));
    clearRefreshCookie(res, this.config);
    this.noContent(res);
  };

  logoutAll = async (req: Request, res: Response): Promise<void> => {
    await this.authService.logoutAll(actorOf(req));
    clearRefreshCookie(res, this.config);
    this.noContent(res);
  };

  forgotPassword = async (req: Request, res: Response): Promise<void> => {
    const parsed = emailBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    await this.authService.forgotPassword(parsed.data.email);
    this.accepted(res, { status: 'accepted' });
  };

  resetPassword = async (req: Request, res: Response): Promise<void> => {
    const parsed = resetPasswordBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    await this.authService.resetPassword(
      parsed.data.email,
      parsed.data.otp,
      parsed.data.newPassword,
    );
    this.ok(res, { status: 'reset' });
  };

  me = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.getMe(actorOf(req));
    this.ok(
      res,
      new MeResponseDto({
        user: result.user,
        organization: result.organization,
        workspace: result.workspace,
        onboarding: result.onboarding,
        roleIds: result.summary.roleIds,
        isSuper: result.summary.isSuper,
        isOrgAdmin: result.summary.isOrgAdmin,
        canInvite: result.summary.canInvite,
      }),
    );
  };

  updateMe = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateProfileBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const user = await this.authService.updateProfile(actorOf(req), parsed.data);
    this.ok(res, new UserResponseDto(user));
  };

  changePassword = async (req: Request, res: Response): Promise<void> => {
    const parsed = changePasswordBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const user = await this.authService.changePassword(
      actorOf(req),
      parsed.data.currentPassword,
      parsed.data.newPassword,
    );
    this.ok(res, new UserResponseDto(user));
  };

  listSessions = async (req: Request, res: Response): Promise<void> => {
    const sessions = await this.authService.listSessions(actorOf(req));
    this.ok(
      res,
      sessions.map((session) => new SessionResponseDto(session)),
    );
  };

  revokeSession = async (req: Request, res: Response): Promise<void> => {
    const parsed = uuidSchema.safeParse(
      Array.isArray(req.params.id) ? req.params.id[0] : req.params.id,
    );

    if (!parsed.success) {
      throw new ValidationError({ id: 'Must be a UUID' });
    }

    await this.authService.revokeSession(actorOf(req), parsed.data);
    this.noContent(res);
  };

  private okSession(res: Response, result: AuthenticatedResult, extra: Record<string, unknown> = {}): void {
    setRefreshCookie(res, result.tokens.refreshToken, this.config);
    this.ok(res, { ...this.toSession(result), ...extra });
  }

  private toSession(result: AuthenticatedResult): AuthSessionResponseDto {
    return new AuthSessionResponseDto({
      ...result.tokens,
      user: result.user,
      organization: result.organization,
      workspace: result.workspace,
      onboarding: result.onboarding,
      roleIds: result.roleIds,
      isSuper: result.isSuper,
      isOrgAdmin: result.isOrgAdmin,
      canInvite: result.canInvite,
    });
  }
}
