import { z } from 'zod';

const dateField = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD date')
  .nullable()
  .optional();

export const createProjectBodySchema = z.object({
  name: z.string().trim().min(2).max(120),
  code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(40)
    .optional(),
  description: z.string().trim().max(4000).optional(),
  statusId: z.uuid(),
  priorityId: z.uuid(),
  healthId: z.uuid(),
  startOn: dateField,
  dueOn: dateField,
  color: z.string().trim().max(32).optional(),
  departmentId: z.uuid().nullable().optional(),
  budgetAmount: z.number().nonnegative().nullable().optional(),
  currencyId: z.uuid(),
});

export const updateProjectBodySchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    statusId: z.uuid().optional(),
    priorityId: z.uuid().optional(),
    healthId: z.uuid().optional(),
    startOn: dateField,
    dueOn: dateField,
    color: z.string().trim().max(32).nullable().optional(),
    departmentId: z.uuid().nullable().optional(),
    budgetAmount: z.number().nonnegative().nullable().optional(),
    currencyId: z.uuid().optional(),
  })
  .refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: 'Change at least one field',
  });

export const inviteProjectMembersBodySchema = z.object({
  userIds: z.array(z.uuid()).min(1).max(25),
  role: z.enum(['member', 'viewer']).default('member'),
});

export const respondInvitationBodySchema = z.object({
  token: z.string().trim().min(32).max(200),
  decision: z.enum(['accept', 'decline']),
});

export type CreateProjectBody = z.infer<typeof createProjectBodySchema>;
export type UpdateProjectBody = z.infer<typeof updateProjectBodySchema>;
export type InviteProjectMembersBody = z.infer<typeof inviteProjectMembersBodySchema>;
export type RespondInvitationBody = z.infer<typeof respondInvitationBodySchema>;

export const replacePinsBodySchema = z.object({
  pins: z
    .array(
      z.object({
        href: z
          .string()
          .trim()
          .min(1)
          .max(400)
          .regex(/^\/org\/[^\s]+$/, 'Pins must point inside the app'),
        label: z.string().trim().min(1).max(120),
        hint: z.string().trim().max(120).nullable().optional(),
      }),
    )
    .max(10),
});

export type ReplacePinsBody = z.infer<typeof replacePinsBodySchema>;
