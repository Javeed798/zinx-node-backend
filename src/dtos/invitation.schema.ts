import { z } from 'zod';

const passwordSchema = z.string().min(10).max(128);

export const createInvitationBodySchema = z
  .object({
    email: z.string().trim().email().max(254),
    roleId: z.string().uuid(),
    workspaceIds: z.array(z.string().uuid()).min(1).max(50),
    password: passwordSchema,
  })
  .strict();

export const acceptInvitationBodySchema = z
  .object({
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
    newPassword: passwordSchema,
  })
  .strict();
