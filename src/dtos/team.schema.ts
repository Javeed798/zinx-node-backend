import { z } from 'zod';

export const createTeamBodySchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).optional(),
  /** Workspace member who leads the team (required). */
  leadUserId: z.uuid(),
});

export const inviteTeamBodySchema = z.object({
  userIds: z.array(z.uuid()).min(1).max(20),
  role: z.enum(['manager', 'member']),
});

export const linkProjectBodySchema = z.object({
  projectId: z.uuid(),
});

export const updateTeamBodySchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  description: z
    .string()
    .trim()
    .max(500)
    .transform((v) => (v.length === 0 ? null : v))
    .nullable()
    .optional(),
});

export const addTeamMemberBodySchema = z.object({
  userId: z.uuid(),
  role: z.enum(['manager', 'member']).default('member'),
});

export const updateTeamMemberBodySchema = z.object({
  role: z.enum(['lead', 'manager', 'member']),
});

export type CreateTeamBody = z.infer<typeof createTeamBodySchema>;
export type InviteTeamBody = z.infer<typeof inviteTeamBodySchema>;
export type LinkProjectBody = z.infer<typeof linkProjectBodySchema>;
export type UpdateTeamBody = z.infer<typeof updateTeamBodySchema>;
export type AddTeamMemberBody = z.infer<typeof addTeamMemberBodySchema>;
export type UpdateTeamMemberBody = z.infer<typeof updateTeamMemberBodySchema>;
