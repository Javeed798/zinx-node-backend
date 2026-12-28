import { z } from 'zod';

const passwordSchema = z.string().min(10).max(128);

export const signupBodySchema = z
  .object({
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
    email: z.string().trim().email().max(254),
    password: passwordSchema,
    phone: z.string().trim().min(7).max(17).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    locale: z.string().trim().min(2).max(16).optional(),
  })
  .strict();

export type SignupBody = z.infer<typeof signupBodySchema>;

export const emailOtpBodySchema = z
  .object({
    email: z.string().trim().email(),
    otp: z.string().trim().regex(/^\d{6}$/),
  })
  .strict();

export const emailBodySchema = z
  .object({
    email: z.string().trim().email(),
  })
  .strict();

export const loginBodySchema = z
  .object({
    email: z.string().trim().email(),
    password: z.string().min(1),
  })
  .strict();

export const refreshBodySchema = z
  .object({
    refreshToken: z.string().min(16).optional(),
  })
  .strict();

export const resetPasswordBodySchema = z
  .object({
    email: z.string().trim().email(),
    otp: z.string().trim().regex(/^\d{6}$/),
    newPassword: passwordSchema,
  })
  .strict();

export const changePasswordBodySchema = z
  .object({
    currentPassword: z.string().min(1),
    newPassword: passwordSchema,
  })
  .strict();

export const updateProfileBodySchema = z
  .object({
    firstName: z.string().trim().min(1).max(80).optional(),
    lastName: z.string().trim().min(1).max(80).optional(),
    phone: z.string().trim().min(7).max(17).nullable().optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    locale: z.string().trim().min(2).max(16).optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'At least one field is required',
  });

export type UpdateProfileBody = z.infer<typeof updateProfileBodySchema>;

const totpCode = z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code');
const recoveryCode = z.string().trim().min(8).max(20);

export const mfaLoginBodySchema = z
  .object({
    challengeToken: z.string().min(20).max(200),
    code: totpCode.optional(),
    recoveryCode: recoveryCode.optional(),
  })
  .strict()
  .refine((b) => Boolean(b.code) !== Boolean(b.recoveryCode), { message: 'Send either a code or a recovery code', path: ['code'] });

export const mfaChallengeBodySchema = z.object({ challengeToken: z.string().min(20).max(200) }).strict();

export const mfaEnrollBodySchema = z.object({ challengeToken: z.string().min(20).max(200), code: totpCode }).strict();

export const mfaPasswordBodySchema = z.object({ password: z.string().min(1) }).strict();

export const mfaCodeBodySchema = z.object({ code: totpCode }).strict();

export const mfaDisableBodySchema = z
  .object({ password: z.string().min(1), code: totpCode.optional(), recoveryCode: recoveryCode.optional() })
  .strict()
  .refine((b) => Boolean(b.code) !== Boolean(b.recoveryCode), { message: 'Send either a code or a recovery code', path: ['code'] });
