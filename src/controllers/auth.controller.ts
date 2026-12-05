import type { Request, Response } from 'express';
import { z } from 'zod';

import {
  changePasswordBodySchema,
  emailBodySchema,
  emailOtpBodySchema,
  loginBodySchema,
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
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { zodDetails } from '../http/zod-details.js';
import type { AuthService, AuthenticatedResult } from '../services/auth.service.js';
import { BaseController } from './base.controller.js';

const uuidSchema = z.string().uuid();

export class AuthController extends BaseController {
  constructor(private readonly authService: AuthService) {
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
    this.ok(res, this.toSession(result));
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

    this.ok(res, this.toSession(result));
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    const parsed = refreshBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const result = await this.authService.refresh(parsed.data.refreshToken);
    this.ok(res, this.toSession(result));
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    await this.authService.logout(actorOf(req));
    this.noContent(res);
  };

  logoutAll = async (req: Request, res: Response): Promise<void> => {
    await this.authService.logoutAll(actorOf(req));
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
