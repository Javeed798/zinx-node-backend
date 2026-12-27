import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'automation_eval_datasets' })
export class AutomationEvalDatasetRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'automation_eval_cases' })
export class AutomationEvalCaseRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'dataset_id' })
  datasetId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'jsonb', name: 'trigger_data' })
  triggerData!: object;

  @Column({ type: 'jsonb' })
  expected!: object;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'automation_eval_runs' })
export class AutomationEvalRunRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'dataset_id' })
  datasetId!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'int' })
  passed!: number;

  @Column({ type: 'int' })
  failed!: number;

  @Column({ type: 'jsonb' })
  results!: object[];

  @Column({ type: 'uuid', name: 'started_by', nullable: true })
  startedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'started_at' })
  startedAt!: Date;

  @Column({ type: 'timestamptz', name: 'finished_at', nullable: true })
  finishedAt!: Date | null;
}

@Entity({ name: 'automation_run_jobs' })
export class AutomationRunJobRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'uuid', name: 'execution_id' })
  executionId!: string;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'int' })
  attempts!: number;

  @Column({ type: 'text', name: 'last_error', nullable: true })
  lastError!: string | null;

  @Column({ type: 'timestamptz', name: 'claimed_at', nullable: true })
  claimedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'finished_at', nullable: true })
  finishedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'automation_wait_tokens' })
export class AutomationWaitTokenRecord {
  @PrimaryColumn('text', { name: 'token_hash' })
  tokenHash!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'execution_id' })
  executionId!: string;

  @Column({ type: 'text', name: 'node_id' })
  nodeId!: string;

  @Column({ type: 'timestamptz', name: 'expires_at' })
  expiresAt!: Date;

  @Column({ type: 'timestamptz', name: 'consumed_at', nullable: true })
  consumedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
