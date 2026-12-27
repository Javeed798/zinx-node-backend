import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'automation_ops_settings' })
export class AutomationOpsSettingsRecord {
  @PrimaryColumn('uuid', { name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text', array: true, name: 'redact_keys' })
  redactKeys!: string[];

  @Column({ type: 'boolean', name: 'require_publish_approval' })
  requirePublishApproval!: boolean;

  @Column({ type: 'boolean', name: 'use_production_graph' })
  useProductionGraph!: boolean;

  @Column({ type: 'int', name: 'max_concurrent_runs' })
  maxConcurrentRuns!: number;

  @Column({ type: 'int', name: 'sla_minutes' })
  slaMinutes!: number;

  @Column({ type: 'boolean', name: 'async_runs' })
  asyncRuns!: boolean;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'automation_environments' })
export class AutomationEnvironmentRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'boolean', name: 'is_production' })
  isProduction!: boolean;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'automation_deployments' })
export class AutomationDeploymentRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'environment_id' })
  environmentId!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'uuid', name: 'version_id', nullable: true })
  versionId!: string | null;

  @Column({ type: 'jsonb' })
  graph!: Record<string, unknown>;

  @Column({ type: 'jsonb' })
  settings!: Record<string, unknown>;

  @Column({ type: 'text', nullable: true })
  comment!: string | null;

  @Column({ type: 'uuid', name: 'deployed_by', nullable: true })
  deployedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'deployed_at' })
  deployedAt!: Date;

  @Column({ type: 'timestamptz', name: 'rolled_back_at', nullable: true })
  rolledBackAt!: Date | null;
}

@Entity({ name: 'automation_webhook_guards' })
export class AutomationWebhookGuardRecord {
  @PrimaryColumn('uuid', { name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text', name: 'hmac_secret', nullable: true })
  hmacSecret!: string | null;

  @Column({ type: 'text', name: 'header_name', nullable: true })
  headerName!: string | null;

  @Column({ type: 'text', name: 'header_value', nullable: true })
  headerValue!: string | null;

  @Column({ type: 'text', array: true, name: 'ip_allowlist' })
  ipAllowlist!: string[];

  @Column({ type: 'boolean', name: 'require_idempotency' })
  requireIdempotency!: boolean;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'automation_dead_letters' })
export class AutomationDeadLetterRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'uuid', name: 'execution_id' })
  executionId!: string;

  @Column({ type: 'text', name: 'failed_node_id', nullable: true })
  failedNodeId!: string | null;

  @Column({ type: 'text', name: 'error_message', nullable: true })
  errorMessage!: string | null;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'resolved_at', nullable: true })
  resolvedAt!: Date | null;

  @Column({ type: 'uuid', name: 'resolved_by', nullable: true })
  resolvedBy!: string | null;
}

@Entity({ name: 'automation_alert_policies' })
export class AutomationAlertPolicyRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'workflow_id', nullable: true })
  workflowId!: string | null;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'boolean', name: 'on_failure' })
  onFailure!: boolean;

  @Column({ type: 'int', name: 'sla_minutes', nullable: true })
  slaMinutes!: number | null;

  @Column({ type: 'text', name: 'notify_email', nullable: true })
  notifyEmail!: string | null;

  @Column({ type: 'text', name: 'slack_webhook', nullable: true })
  slackWebhook!: string | null;

  @Column({ type: 'boolean' })
  enabled!: boolean;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'automation_alert_events' })
export class AutomationAlertEventRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'policy_id', nullable: true })
  policyId!: string | null;

  @Column({ type: 'uuid', name: 'workflow_id', nullable: true })
  workflowId!: string | null;

  @Column({ type: 'uuid', name: 'execution_id', nullable: true })
  executionId!: string | null;

  @Column({ type: 'text' })
  kind!: string;

  @Column({ type: 'text' })
  message!: string;

  @Column({ type: 'boolean' })
  delivered!: boolean;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'automation_snippets' })
export class AutomationSnippetRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'jsonb' })
  graph!: Record<string, unknown>;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'automation_custom_connectors' })
export class AutomationCustomConnectorRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', name: 'base_url' })
  baseUrl!: string;

  @Column({ type: 'text', name: 'auth_kind' })
  authKind!: string;

  @Column({ type: 'uuid', name: 'credential_id', nullable: true })
  credentialId!: string | null;

  @Column({ type: 'jsonb' })
  operations!: unknown[];

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'automation_pin_data' })
export class AutomationPinDataRecord {
  @PrimaryColumn('uuid', { name: 'workflow_id' })
  workflowId!: string;

  @PrimaryColumn('text', { name: 'node_id' })
  nodeId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'jsonb' })
  payload!: Record<string, unknown>;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'automation_comments' })
export class AutomationCommentRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'text', name: 'node_id', nullable: true })
  nodeId!: string | null;

  @Column({ type: 'text' })
  body!: string;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'automation_api_keys' })
export class AutomationApiKeyRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', name: 'token_hash' })
  tokenHash!: string;

  @Column({ type: 'text', name: 'token_prefix' })
  tokenPrefix!: string;

  @Column({ type: 'text', array: true })
  scopes!: string[];

  @Column({ type: 'timestamptz', name: 'last_used_at', nullable: true })
  lastUsedAt!: Date | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'revoked_at', nullable: true })
  revokedAt!: Date | null;
}

@Entity({ name: 'automation_publish_requests' })
export class AutomationPublishRequestRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'text', nullable: true })
  comment!: string | null;

  @Column({ type: 'uuid', name: 'requested_by', nullable: true })
  requestedBy!: string | null;

  @Column({ type: 'uuid', name: 'decided_by', nullable: true })
  decidedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'decided_at', nullable: true })
  decidedAt!: Date | null;
}
