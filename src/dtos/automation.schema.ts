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

export const workflowSettingsSchema = z
  .object({
    /** Workflow started (mode `error`) when a production run of this workflow fails. */
    errorWorkflowId: z.string().uuid().nullable().optional(),
    timezone: z.string().trim().max(64).optional(),
    notes: z.string().max(4000).optional(),
    /** Manual minutes one successful run replaces; drives Insights "time saved". */
    timeSavedMinutes: z.number().min(0).max(10_000).optional(),
  })
  .passthrough();

export const updateWorkflowBodySchema = createWorkflowBodySchema
  .partial()
  .extend({
    scheduleIntervalMinutes: z.number().int().min(1).max(43_200).nullable().optional(),
    settings: workflowSettingsSchema.optional(),
  });
export type UpdateWorkflowBody = z.output<typeof updateWorkflowBodySchema>;

export const executeWorkflowBodySchema = z.object({
  triggerData: z.record(z.string(), z.unknown()).optional(),
  /** When set, runs from the trigger through this node (inclusive). */
  nodeId: z.string().min(1).optional(),
  /** When true, the run is queued for the worker instead of executing inline. */
  queue: z.boolean().optional(),
});
export type ExecuteWorkflowBody = z.output<typeof executeWorkflowBodySchema>;

export const createCredentialBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z
    .union([
      z.enum([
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
        'oauth2',
      ]),
      /** Connection for a catalog app, e.g. `app:slack`. */
      z.string().regex(/^app:[A-Za-z0-9]+$/),
    ])
    .optional(),
  webhookUrl: z.string().trim().url().max(2000).optional(),
  fromEmail: z.string().trim().email().max(320).optional(),
  fromName: z.string().trim().max(200).optional(),
  baseUrl: z.string().trim().url().max(500).or(z.literal('')).optional(),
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
  apiSecret: z.string().max(8000).optional(),
  accessToken: z.string().max(8000).optional(),
  refreshToken: z.string().max(8000).optional(),
  tokenUrl: z.string().trim().url().max(2000).or(z.literal('')).optional(),
  clientId: z.string().trim().max(500).optional(),
  clientSecret: z.string().max(8000).optional(),
  scopes: z.string().trim().max(1000).optional(),
  expiresAt: z.string().trim().max(40).optional(),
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

export const dataTableRowBodySchema = z.object({
  data: z.record(z.string(), z.unknown()),
});
export type DataTableRowBody = z.output<typeof dataTableRowBodySchema>;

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

export const copilotDraftBodySchema = z.object({
  prompt: z.string().trim().min(5).max(4000),
  /** AI model credential to draft with; omitted = first AI credential, `useAi: false` = rules only. */
  credentialId: z.string().uuid().optional(),
  useAi: z.boolean().optional(),
});
export type CopilotDraftBody = z.output<typeof copilotDraftBodySchema>;

export const bulkWorkflowBodySchema = z.object({
  workflowIds: z.array(z.string().uuid()).min(1),
  action: z.enum(['activate', 'deactivate', 'archive', 'delete']),
});
export type BulkWorkflowBody = z.output<typeof bulkWorkflowBodySchema>;

const variableKey = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use letters, numbers and underscores; start with a letter');

export const createVariableBodySchema = z.object({
  key: variableKey,
  value: z.string().max(10_000),
  isSecret: z.boolean().optional(),
  description: z.string().trim().max(500).optional().nullable(),
});
export type CreateVariableBody = z.output<typeof createVariableBodySchema>;

export const updateVariableBodySchema = createVariableBodySchema.partial();
export type UpdateVariableBody = z.output<typeof updateVariableBodySchema>;

export const kvSetBodySchema = z.object({
  namespace: z.string().trim().min(1).max(200),
  key: z.string().trim().min(1).max(500),
  value: z.unknown(),
  ttlMinutes: z.number().int().min(1).max(525_600).optional().nullable(),
});
export type KvSetBody = z.output<typeof kvSetBodySchema>;

export const executionSearchQuerySchema = z.object({
  workflowId: z.string().uuid().optional(),
  status: z.enum(['running', 'success', 'error', 'waiting', 'cancelled']).optional(),
  mode: z.string().max(40).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export type ExecutionSearchQuery = z.output<typeof executionSearchQuerySchema>;

export const bulkExecutionBodySchema = z.object({
  executionIds: z.array(z.string().uuid()).min(1).max(500),
  action: z.enum(['delete', 'retry']),
});
export type BulkExecutionBody = z.output<typeof bulkExecutionBodySchema>;

export const pruneExecutionsBodySchema = z.object({
  olderThanDays: z.number().int().min(1).max(3650),
});

export const importWorkflowBodySchema = z.object({
  /** Holqen export (`format: holqen.workflow/v1`) or a raw n8n workflow JSON. */
  workflow: z.record(z.string(), z.unknown()),
  name: z.string().trim().min(1).max(200).optional(),
});
export type ImportWorkflowBody = z.output<typeof importWorkflowBodySchema>;
