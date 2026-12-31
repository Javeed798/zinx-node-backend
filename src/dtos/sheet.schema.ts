import { z } from 'zod';

const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

export const createSheetFolderBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  color: color.optional(),
});

export const updateSheetFolderBodySchema = createSheetFolderBodySchema.partial();

export const createSheetBookBodySchema = z.object({
  name: z.string().trim().min(1).max(180),
  folderId: z.uuid().nullable().optional(),
  template: z.enum(['blank', 'budget', 'pipeline', 'timesheet']).optional(),
});

export const updateSheetBookBodySchema = z.object({
  name: z.string().trim().min(1).max(180).optional(),
  starred: z.boolean().optional(),
  folderId: z.uuid().nullable().optional(),
});

export const saveWorkbookBodySchema = z.object({
  version: z.number().int().positive(),
  workbook: z.unknown(),
  snapshot: z.boolean().optional(),
});

export const sheetListQuerySchema = z.object({
  view: z.enum(['all', 'mine', 'starred', 'trash']).optional(),
  q: z.string().trim().max(120).optional(),
  folderId: z.uuid().optional(),
});

export const createSheetCommentBodySchema = z.object({
  sheetId: z.string().trim().min(1).max(40),
  cell: z.string().trim().regex(/^[A-Za-z]{1,3}[1-9][0-9]{0,4}$/),
  body: z.string().trim().min(1).max(4000),
});

export const createSheetInviteBodySchema = z.object({
  email: z.string().trim().email().max(180),
  role: z.enum(['VIEW', 'EDIT']).optional(),
});

export const sheetPresenceBodySchema = z.object({
  color: color.optional(),
  sheetId: z.string().trim().min(1).max(40).nullable().optional(),
  cell: z.string().trim().regex(/^[A-Za-z]{1,3}[1-9][0-9]{0,4}$/).nullable().optional(),
  editing: z.boolean().optional(),
});

export const createSheetShareLinkBodySchema = z.object({
  role: z.enum(['VIEW', 'EDIT']).optional(),
});

export type CreateSheetFolderBody = z.infer<typeof createSheetFolderBodySchema>;
export type UpdateSheetFolderBody = z.infer<typeof updateSheetFolderBodySchema>;
export type CreateSheetBookBody = z.infer<typeof createSheetBookBodySchema>;
export type UpdateSheetBookBody = z.infer<typeof updateSheetBookBodySchema>;
export type SaveWorkbookBody = z.infer<typeof saveWorkbookBodySchema>;
export type SheetListQuery = z.infer<typeof sheetListQuerySchema>;
export type CreateSheetCommentBody = z.infer<typeof createSheetCommentBodySchema>;
export type CreateSheetInviteBody = z.infer<typeof createSheetInviteBodySchema>;
export type SheetPresenceBody = z.infer<typeof sheetPresenceBodySchema>;
export type CreateSheetShareLinkBody = z.infer<typeof createSheetShareLinkBodySchema>;
