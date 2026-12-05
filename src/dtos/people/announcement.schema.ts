import { z } from 'zod';

const instant = z.iso.datetime({ offset: true });

const fields = {
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(20_000),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
  isPinned: z.boolean().optional(),
  publishedAt: instant.nullable().optional(),
  expiresAt: instant.nullable().optional(),
  targetDepartmentId: z.uuid().nullable().optional(),
};

export const createAnnouncementBodySchema = z.object(fields);

export const updateAnnouncementBodySchema = z
  .object({ ...fields, title: fields.title.optional(), content: fields.content.optional() })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');

export const listAnnouncementsQuerySchema = z.object({
  status: z.enum(['draft', 'published', 'archived']).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

export type CreateAnnouncementBody = z.infer<typeof createAnnouncementBodySchema>;
export type UpdateAnnouncementBody = z.infer<typeof updateAnnouncementBodySchema>;
export type ListAnnouncementsQuery = z.infer<typeof listAnnouncementsQuerySchema>;
