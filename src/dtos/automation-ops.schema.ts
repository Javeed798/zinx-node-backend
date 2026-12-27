import { z } from 'zod';

export const opsSettingsBodySchema = z.object({
  redactKeys: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  requirePublishApproval: z.boolean().optional(),
  useProductionGraph: z.boolean().optional(),
  maxConcurrentRuns: z.number().int().min(1).max(500).optional(),
  slaMinutes: z.number().int().min(1).max(1440).optional(),
  asyncRuns: z.boolean().optional(),
});
export type OpsSettingsBody = z.output<typeof opsSettingsBodySchema>;

export const promoteBodySchema = z.object({
  workflowId: z.string().uuid(),
  environmentId: z.string().uuid(),
  comment: z.string().trim().max(500).optional(),
});
export type PromoteBody = z.output<typeof promoteBodySchema>;

export const webhookGuardBodySchema = z.object({
  hmacSecret: z.string().max(500).optional().nullable(),
  headerName: z.string().trim().max(120).optional().nullable(),
  headerValue: z.string().max(500).optional().nullable(),
  ipAllowlist: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  requireIdempotency: z.boolean().optional(),
});
export type WebhookGuardBody = z.output<typeof webhookGuardBodySchema>;

export const alertPolicyBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  workflowId: z.string().uuid().optional().nullable(),
  onFailure: z.boolean().optional(),
  slaMinutes: z.number().int().min(1).max(1440).optional().nullable(),
  notifyEmail: z.string().trim().email().max(320).optional().nullable().or(z.literal('')),
  slackWebhook: z.string().trim().url().max(2000).optional().nullable().or(z.literal('')),
  enabled: z.boolean().optional(),
});
export type AlertPolicyBody = z.output<typeof alertPolicyBodySchema>;

export const snippetBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional().nullable(),
  graph: z.object({ nodes: z.array(z.unknown()), edges: z.array(z.unknown()) }),
});
export type SnippetBody = z.output<typeof snippetBodySchema>;

export const connectorOperationSchema = z.object({
  key: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().trim().min(1).max(500),
});

export const connectorBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  baseUrl: z.string().trim().url().max(500),
  authKind: z.enum(['none', 'bearer', 'header', 'basic']).optional(),
  credentialId: z.string().uuid().optional().nullable(),
  operations: z.array(connectorOperationSchema).max(40).optional(),
});
export type ConnectorBody = z.output<typeof connectorBodySchema>;

export const pinBodySchema = z.object({
  nodeId: z.string().min(1).max(120),
  payload: z.record(z.string(), z.unknown()),
});
export type PinBody = z.output<typeof pinBodySchema>;

export const commentBodySchema = z.object({
  body: z.string().trim().min(1).max(4000),
  nodeId: z.string().max(120).optional().nullable(),
});
export type CommentBody = z.output<typeof commentBodySchema>;

export const apiKeyBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  scopes: z.array(z.enum(['invoke', 'mcp'])).min(1).optional(),
});
export type ApiKeyBody = z.output<typeof apiKeyBodySchema>;

export const publishRequestBodySchema = z.object({
  comment: z.string().trim().max(500).optional(),
});

export const publishDecisionBodySchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  comment: z.string().trim().max(500).optional(),
});

export const replayBodySchema = z.object({
  fromNodeId: z.string().min(1).max(120).optional(),
});

export const invokeApiBodySchema = z.object({
  triggerData: z.record(z.string(), z.unknown()).optional(),
});

export const mcpBodySchema = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
