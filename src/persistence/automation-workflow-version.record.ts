import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'automation_workflow_versions' })
export class AutomationWorkflowVersionRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workflow_id' })
  workflowId!: string;

  @Column({ type: 'int', name: 'version_number' })
  versionNumber!: number;

  @Column({ type: 'jsonb' })
  graph!: Record<string, unknown>;

  @Column({ type: 'jsonb' })
  settings!: Record<string, unknown>;

  @Column({ type: 'jsonb' })
  variables!: Record<string, unknown>;

  @Column({ type: 'text', nullable: true })
  checksum!: string | null;

  @Column({ type: 'text', nullable: true })
  comment!: string | null;

  @Column({ type: 'timestamptz', name: 'published_at' })
  publishedAt!: Date;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

}
