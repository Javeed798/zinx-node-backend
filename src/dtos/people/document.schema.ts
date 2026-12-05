import { z } from 'zod';

export const DOCUMENT_CATEGORIES = [
  'identification',
  'work_authorization',
  'tax',
  'banking',
  'emergency_contact',
  'medical',
  'contract',
  'policy',
  'offboarding',
  'company',
  'other',
] as const;
export const DOCUMENT_STATUSES = ['pending', 'uploaded', 'verified', 'rejected', 'expired'] as const;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

/** Multipart text fields arrive as strings; `''` means "not provided". */
const blank = (value: unknown) => (value === '' ? undefined : value);

export const listDocumentsQuerySchema = z.object({
  scope: z.enum(['mine', 'company', 'all']).optional(),
  employeeId: z.uuid().optional(),
  category: z.enum(DOCUMENT_CATEGORIES).optional(),
  status: z.enum(DOCUMENT_STATUSES).optional(),
  search: z.string().trim().max(100).optional(),
});
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

export const createDocumentBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.enum(DOCUMENT_CATEGORIES).default('other'),
  description: text(1000),
  /** Omit for a company-wide document (HR only). */
  employeeId: z.preprocess(blank, z.uuid().optional()),
  /** HR: file under your own employee record instead of a company-wide doc. */
  assignToSelf: z.preprocess(blank, z.coerce.boolean().optional()),
  expiresAt: z.preprocess(blank, isoDate.optional()),
  notes: text(500),
});
export type CreateDocumentBody = z.infer<typeof createDocumentBodySchema>;

export const addVersionBodySchema = z.object({ notes: text(500) });

export const updateDocumentBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    category: z.enum(DOCUMENT_CATEGORIES),
    description: text(1000),
    expiresAt: isoDate.nullable().optional(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type UpdateDocumentBody = z.infer<typeof updateDocumentBodySchema>;

export const reviewDocumentBodySchema = z.object({
  status: z.enum(['verified', 'rejected']),
  notes: text(1000),
});
export type ReviewDocumentBody = z.infer<typeof reviewDocumentBodySchema>;
