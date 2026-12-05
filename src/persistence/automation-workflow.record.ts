import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'automation_workflows' })
export class AutomationWorkflowRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'jsonb' })
  graph!: Record<string, unknown>;

  @Column({ type: 'jsonb' })
  settings!: Record<string, unknown>;

  @Column({ type: 'text', name: 'webhook_token', nullable: true })
  webhookToken!: string | null;

  @Column({ type: 'text', name: 'form_token', nullable: true })
  formToken!: string | null;

  @Column({ type: 'int', name: 'schedule_interval_minutes', nullable: true })
  scheduleIntervalMinutes!: number | null;

  @Column({ type: 'timestamptz', name: 'last_scheduled_at', nullable: true })
  lastScheduledAt!: Date | null;

  @Column({ type: 'uuid', name: 'folder_id', nullable: true })
  folderId!: string | null;

  @Column({ type: 'int', name: 'execution_count' })
  executionCount!: number;

  @Column({ type: 'int', name: 'success_count' })
  successCount!: number;

  @Column({ type: 'int', name: 'error_count' })
  errorCount!: number;

  @Column({ type: 'timestamptz', name: 'last_executed_at', nullable: true })
  lastExecutedAt!: Date | null;

  @Column({ type: 'text', name: 'last_execution_status', nullable: true })
  lastExecutionStatus!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;

}
