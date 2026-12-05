import { z } from 'zod';

const graphNodeSchema = z.object({
  id: z.string(),
  type: z.string(),
  position: z.object({ x: z.number(), y: z.number() }),
  data: z.record(z.string(), z.unknown()).optional(),
});

const graphEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  sourceHandle: z.string().optional().nullable(),
  targetHandle: z.string().optional().nullable(),
});

export const workflowGraphSchema = z.object({
  nodes: z.array(graphNodeSchema),
  edges: z.array(graphEdgeSchema),
});
export type WorkflowGraph = z.output<typeof workflowGraphSchema>;

export const createWorkflowBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional().nullable(),
  status: z.enum(['draft', 'active', 'archived']).optional(),
  graph: workflowGraphSchema.optional(),
});
export type CreateWorkflowBody = z.output<typeof createWorkflowBodySchema>;

export const updateWorkflowBodySchema = createWorkflowBodySchema
  .partial()
  .extend({
    scheduleIntervalMinutes: z.number().int().min(1).max(43_200).nullable().optional(),
  });
export type UpdateWorkflowBody = z.output<typeof updateWorkflowBodySchema>;

export const executeWorkflowBodySchema = z.object({
  triggerData: z.record(z.string(), z.unknown()).optional(),
  /** When set, runs from the trigger through this node (inclusive). */
  nodeId: z.string().min(1).optional(),
});
export type ExecuteWorkflowBody = z.output<typeof executeWorkflowBodySchema>;

export const createCredentialBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z
    .enum([
      'apiKey',
      'basic',
      'generic',
      'postgres',
      'mysql',
      'smtp',
      'slackWebhook',
      'discordWebhook',
      'telegramBot',
      'aiModel',
    ])
    .optional(),
  webhookUrl: z.string().trim().url().max(2000).optional(),
  fromEmail: z.string().trim().email().max(320).optional(),
  fromName: z.string().trim().max(200).optional(),
  baseUrl: z.string().trim().url().max(500).optional(),
  model: z.string().trim().max(200).optional(),
  apiKey: z.string().max(8000).optional(),
  headerName: z.string().trim().max(120).optional(),
  username: z.string().trim().max(200).optional(),
  password: z.string().max(8000).optional(),
  host: z.string().trim().max(500).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  database: z.string().trim().max(200).optional(),
  ssl: z.boolean().optional(),
  botToken: z.string().max(8000).optional(),
});
export type CreateCredentialBody = z.output<typeof createCredentialBodySchema>;

export const updateCredentialBodySchema = createCredentialBodySchema.partial();

export const approvalDecisionBodySchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  comment: z.string().trim().max(2000).optional().nullable(),
});
export type ApprovalDecisionBody = z.output<typeof approvalDecisionBodySchema>;

export const createDataTableBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
});
export type CreateDataTableBody = z.output<typeof createDataTableBodySchema>;

export type UpdateCredentialBody = z.output<typeof updateCredentialBodySchema>;

export const createFolderBodySchema = z.object({
  name: z.string().min(1).max(200),
  parentId: z.string().uuid().optional(),
});
export type CreateFolderBody = z.output<typeof createFolderBodySchema>;

export const updateFolderBodySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  parentId: z.string().uuid().nullable().optional(),
  sortOrder: z.number().int().optional(),
});
export type UpdateFolderBody = z.output<typeof updateFolderBodySchema>;

export const createTagBodySchema = z.object({
  name: z.string().min(1).max(100),
  color: z.string().max(20).optional(),
});
export type CreateTagBody = z.output<typeof createTagBodySchema>;

export const updateTagBodySchema = z.object({
  name: z.string().min(1).max(100).optional(),
  color: z.string().max(20).optional(),
});
export type UpdateTagBody = z.output<typeof updateTagBodySchema>;

export const publishVersionBodySchema = z.object({
  comment: z.string().max(500).optional(),
});
export type PublishVersionBody = z.output<typeof publishVersionBodySchema>;

export const bulkWorkflowBodySchema = z.object({
  workflowIds: z.array(z.string().uuid()).min(1),
  action: z.enum(['activate', 'deactivate', 'archive', 'delete']),
});
export type BulkWorkflowBody = z.output<typeof bulkWorkflowBodySchema>;
