import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_tasks' })
export class ProjectTaskRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'uuid', name: 'parent_id', nullable: true })
  parentId!: string | null;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'uuid', name: 'task_type_id' })
  taskTypeId!: string;

  @Column({ type: 'uuid', name: 'status_id' })
  statusId!: string;

  @Column({ type: 'uuid', name: 'priority_id' })
  priorityId!: string;

  @Column({ type: 'uuid', name: 'assignee_id', nullable: true })
  assigneeId!: string | null;

  @Column({ type: 'uuid', name: 'assigned_by', nullable: true })
  assignedBy!: string | null;

  @Column({ type: 'date', name: 'start_on', nullable: true })
  startOn!: string | null;

  @Column({ type: 'date', name: 'due_on', nullable: true })
  dueOn!: string | null;

  @Column({ type: 'date', name: 'promise_on', nullable: true })
  promiseOn!: string | null;

  @Column({ type: 'boolean' })
  milestone!: boolean;

  @Column({ type: 'timestamptz', name: 'started_at', nullable: true })
  startedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'completed_at', nullable: true })
  completedAt!: Date | null;

  @Column({ type: 'int', name: 'estimate_minutes', nullable: true })
  estimateMinutes!: number | null;

  @Column({ type: 'text', name: 'blocked_reason', nullable: true })
  blockedReason!: string | null;

  @Column({ type: 'int' })
  position!: number;

  @Column({ type: 'uuid', name: 'sprint_id', nullable: true })
  sprintId!: string | null;

  @Column({ type: 'int', name: 'story_points', nullable: true })
  storyPoints!: number | null;

  @Column({ type: 'jsonb', name: 'custom_fields' })
  customFields!: Record<string, unknown>;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}
