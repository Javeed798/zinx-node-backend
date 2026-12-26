import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

const fields = {
  employeeCode: optionalText(40),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: z.string().trim().toLowerCase().email().max(254),
  phone: optionalText(40),
  jobTitle: z.string().trim().min(1).max(120),
  departmentId: z.uuid().nullable().optional(),
  designationId: z.uuid().nullable().optional(),
  managerId: z.uuid().nullable().optional(),
  employmentType: z.enum(['full_time', 'part_time', 'contract', 'intern']).optional(),
  status: z.enum(['pending', 'active', 'inactive', 'on_leave', 'terminated']).optional(),
  joinDate: isoDate,
  leaveDate: isoDate.nullable().optional(),
  salary: z.number().nonnegative().max(1_000_000_000).nullable().optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  address: optionalText(300),
  city: optionalText(100),
  state: optionalText(100),
  country: optionalText(100),
  avatarUrl: optionalText(500),
  bio: optionalText(2000),
  skills: z.array(z.string().trim().min(1).max(40)).max(40).optional(),
  emergencyContactName: optionalText(120),
  emergencyContactPhone: optionalText(40),
  leaveBalance: z.number().min(0).max(1000).optional(),
  overtimeThresholdMinutes: z.number().int().min(60).max(1440).optional(),
};

export const createEmployeeBodySchema = z.object({
  ...fields,
  /** RBAC role for the new user account (defaults to the workspace member role). */
  roleId: z.uuid().optional(),
  /** Create a Holqen login (default true). Login stays disabled until onboarding completes. */
  enableLogin: z.boolean().optional(),
  /** Override temp password (default `Password@123`). User must change it on first sign-in. */
  password: z.string().max(128).optional(),
});

export const updateEmployeeBodySchema = z
  .object({
    ...fields,
    firstName: fields.firstName.optional(),
    lastName: fields.lastName.optional(),
    email: fields.email.optional(),
    jobTitle: fields.jobTitle.optional(),
    joinDate: fields.joinDate.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');

/** What an employee may change about themselves. */
export const updateMyProfileBodySchema = z
  .object({
    phone: fields.phone,
    address: fields.address,
    city: fields.city,
    state: fields.state,
    country: fields.country,
    avatarUrl: fields.avatarUrl,
    bio: fields.bio,
    skills: fields.skills,
    emergencyContactName: fields.emergencyContactName,
    emergencyContactPhone: fields.emergencyContactPhone,
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');

export const listEmployeesQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['pending', 'active', 'inactive', 'on_leave', 'terminated']).optional(),
  departmentId: z.uuid().optional(),
  managerId: z.uuid().optional(),
});

export const importMembersBodySchema = z.object({
  userIds: z.array(z.uuid()).min(1).max(200),
  jobTitle: z.string().trim().min(1).max(120).default('Team member'),
  departmentId: z.uuid().nullable().optional(),
  joinDate: isoDate.optional(),
});

export type CreateEmployeeBody = z.infer<typeof createEmployeeBodySchema>;
export type UpdateEmployeeBody = z.infer<typeof updateEmployeeBodySchema>;
export type UpdateMyProfileBody = z.infer<typeof updateMyProfileBodySchema>;
export type ListEmployeesQuery = z.infer<typeof listEmployeesQuerySchema>;
export type ImportMembersBody = z.infer<typeof importMembersBodySchema>;
