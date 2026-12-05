import { z } from 'zod';

const uuid = z.string().uuid();

export const boardKindSchema = z.enum([
  'diagram',
  'mindmap',
  'concept',
  'flowchart',
  'brainstorm',
  'workshop',
  'floor',
]);

export const createBoardSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(4000).nullable().optional(),
  projectId: uuid.nullable().optional(),
  templateId: uuid.optional(),
  templateSlug: z.string().min(1).max(80).optional(),
  kind: boardKindSchema.optional(),
});

export const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(['VIEW', 'EDIT', 'PRESENT']).optional(),
});

export const patchBoardSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(4000).nullable().optional(),
  projectId: uuid.nullable().optional(),
  document: z.unknown().optional(),
  presentationMode: z.boolean().optional(),
});

export const commentSchema = z.object({
  body: z.string().min(1).max(8000),
  parentId: uuid.nullable().optional(),
  anchor: z.record(z.string(), z.unknown()).optional(),
});

export const patchCommentSchema = z.object({
  body: z.string().min(1).max(8000).optional(),
  resolvedAt: z.string().datetime().nullable().optional(),
});

export const presenceSchema = z.object({
  color: z.string().max(16).optional(),
  cursor: z.object({ x: z.number(), y: z.number() }).nullable().optional(),
  viewport: z.object({ x: z.number(), y: z.number(), scale: z.number() }).nullable().optional(),
});

export const revisionSchema = z.object({
  label: z.string().max(200).nullable().optional(),
  document: z.unknown(),
});

export const assumptionSchema = z.object({
  title: z.string().min(1).max(500),
  detail: z.string().max(8000).nullable().optional(),
  confidence: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
  status: z.enum(['OPEN', 'VALIDATED', 'INVALIDATED']).optional(),
  linkedNodeIds: z.array(z.string()).optional(),
});

export const patchAssumptionSchema = assumptionSchema.partial();

export const facilitationSchema = z.object({
  type: z.enum(['POLL', 'TIMER', 'DOT_VOTE']),
  title: z.string().max(200).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const patchFacilitationSchema = z.object({
  title: z.string().max(200).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  isClosed: z.boolean().optional(),
});

export const voteSchema = z.object({
  voterKey: z.string().min(4).max(128),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const shareLinkSchema = z.object({
  role: z.enum(['VIEW', 'COMMENT', 'EDIT']).optional(),
  label: z.string().max(120).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

export const exportSchema = z.object({
  format: z.enum(['PNG', 'SVG', 'JSON', 'MARKDOWN_CHRONICLE']),
  byteSize: z.number().int().positive().optional(),
  note: z.string().max(20_000).nullable().optional(),
});

export const diagramSourceSchema = z.object({
  kind: z.enum(['MERMAID', 'PLANTUML', 'SQL_SCHEMA', 'CSV_GRAPH', 'JSON_GRAPH', 'ERASER_DSL']),
  title: z.string().max(200).nullable().optional(),
  source: z.string().min(1).max(500_000),
  syntaxOk: z.boolean().optional(),
  lastError: z.string().max(4000).nullable().optional(),
  linkedNodeIds: z.array(z.string()).optional(),
});

export const patchDiagramSourceSchema = diagramSourceSchema.partial().omit({ kind: true });

export const importSchema = z.object({
  format: z.enum(['MERMAID', 'SVG', 'JSON_SCENE', 'CSV', 'OTHER']).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const templateSchema = z.object({
  title: z.string().min(1).max(200),
  slug: z.string().min(1).max(80).optional(),
  category: z.string().min(1).max(80),
  description: z.string().max(4000).nullable().optional(),
  document: z.unknown(),
  isFeatured: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  thumbnailDataUrl: z.string().max(500_000).nullable().optional(),
});

export const integrationSchema = z.object({
  name: z.string().min(1).max(120),
  targetUrl: z.string().url().max(4000),
  provider: z.enum(['GENERIC_JSON', 'SLACK_COMPATIBLE']).optional(),
  whiteboardId: uuid.nullable().optional(),
  events: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
});

export const patchIntegrationSchema = integrationSchema.partial();

export const shareDocumentSchema = z.object({
  document: z.unknown(),
});
