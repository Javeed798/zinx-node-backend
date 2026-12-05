import { z } from 'zod';

const kind = z.enum(['document', 'note', 'template']);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

export const createFolderBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  color: color.optional(),
});

export const updateFolderBodySchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  color: color.optional(),
});

export const createDocumentBodySchema = z.object({
  name: z.string().trim().min(1).max(180),
  summary: z.string().trim().max(400).optional(),
  body: z.string().max(100_000).optional(),
  kind: kind.optional(),
  folderId: z.uuid().nullable().optional(),
});

const propertySchema = z.object({
  id: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(40),
  value: z.string().trim().max(160),
});

export const updateDocumentBodySchema = createDocumentBodySchema.partial().extend({
  starred: z.boolean().optional(),
  content: z.object({ type: z.string().max(40) }).passthrough().nullable().optional(),
  status: z.enum(['draft', 'published']).optional(),
  properties: z.array(propertySchema).max(12).optional(),
  icon: z.string().trim().max(40).nullable().optional(),
  coverAssetId: z.uuid().nullable().optional(),
});

export const createCommentBodySchema = z.object({
  body: z.string().trim().min(1).max(4000),
});

export const documentListQuerySchema = z.object({
  view: z.enum(['all', 'mine', 'shared', 'starred', 'templates', 'trash']).optional(),
  q: z.string().trim().max(120).optional(),
  kind: kind.optional(),
  ownerId: z.uuid().optional(),
  folderId: z.uuid().optional(),
});

export type CreateFolderBody = z.infer<typeof createFolderBodySchema>;
export type UpdateFolderBody = z.infer<typeof updateFolderBodySchema>;
export type CreateDocumentBody = z.infer<typeof createDocumentBodySchema>;
export type UpdateDocumentBody = z.infer<typeof updateDocumentBodySchema>;
export type CreateCommentBody = z.infer<typeof createCommentBodySchema>;
export type DocumentListQuery = z.infer<typeof documentListQuerySchema>;
