import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_labels' })
export class PrjLabelRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  color!: string;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'prj_task_assignees' })
export class PrjTaskAssigneeRecord {
  @PrimaryColumn('uuid', { name: 'task_id' })
  taskId!: string;

  @PrimaryColumn('uuid', { name: 'user_id' })
  userId!: string;

  @Column({ type: 'uuid', name: 'assigned_by', nullable: true })
  assignedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_task_labels' })
export class PrjTaskLabelRecord {
  @PrimaryColumn('uuid', { name: 'task_id' })
  taskId!: string;

  @PrimaryColumn('uuid', { name: 'label_id' })
  labelId!: string;
}

@Entity({ name: 'prj_task_watchers' })
export class PrjTaskWatcherRecord {
  @PrimaryColumn('uuid', { name: 'task_id' })
  taskId!: string;

  @PrimaryColumn('uuid', { name: 'user_id' })
  userId!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_task_links' })
export class PrjTaskLinkRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'from_task_id' })
  fromTaskId!: string;

  @Column({ type: 'uuid', name: 'to_task_id' })
  toTaskId!: string;

  @Column({ type: 'text' })
  kind!: 'related' | 'blocks' | 'blocked_by' | 'duplicates';

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_task_templates' })
export class PrjTaskTemplateRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id', nullable: true })
  projectId!: string | null;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'uuid', name: 'task_type_id', nullable: true })
  taskTypeId!: string | null;

  @Column({ type: 'uuid', name: 'priority_id', nullable: true })
  priorityId!: string | null;

  @Column({ type: 'int', name: 'estimate_minutes', nullable: true })
  estimateMinutes!: number | null;

  @Column({ type: 'jsonb' })
  checklist!: string[];

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'prj_task_recurrences' })
export class PrjTaskRecurrenceRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'uuid', name: 'source_task_id', nullable: true })
  sourceTaskId!: string | null;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'text' })
  cadence!: 'daily' | 'weekly' | 'monthly';

  @Column({ type: 'int', name: 'interval_n' })
  intervalN!: number;

  @Column({ type: 'date', name: 'next_on' })
  nextOn!: string;

  @Column({ type: 'uuid', name: 'assignee_id', nullable: true })
  assigneeId!: string | null;

  @Column({ type: 'uuid', name: 'task_type_id' })
  taskTypeId!: string;

  @Column({ type: 'uuid', name: 'priority_id' })
  priorityId!: string;

  @Column({ type: 'uuid', name: 'status_id' })
  statusId!: string;

  @Column({ type: 'boolean' })
  active!: boolean;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_releases' })
export class PrjReleaseRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id', nullable: true })
  projectId!: string | null;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  version!: string | null;

  @Column({ type: 'text' })
  status!: 'planned' | 'in_progress' | 'shipped' | 'cancelled';

  @Column({ type: 'date', name: 'target_on', nullable: true })
  targetOn!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'prj_release_tasks' })
export class PrjReleaseTaskRecord {
  @PrimaryColumn('uuid', { name: 'release_id' })
  releaseId!: string;

  @PrimaryColumn('uuid', { name: 'task_id' })
  taskId!: string;
}

@Entity({ name: 'prj_sprint_snapshots' })
export class PrjSprintSnapshotRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'sprint_id' })
  sprintId!: string;

  @Column({ type: 'date', name: 'captured_on' })
  capturedOn!: string;

  @Column({ type: 'int', name: 'remaining_points' })
  remainingPoints!: number;

  @Column({ type: 'int', name: 'completed_points' })
  completedPoints!: number;

  @Column({ type: 'int', name: 'remaining_tasks' })
  remainingTasks!: number;
}

@Entity({ name: 'prj_saved_views' })
export class PrjSavedViewRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  surface!: 'tasks' | 'board' | 'backlog';

  @Column({ type: 'jsonb' })
  filters!: Record<string, unknown>;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_intake_forms' })
export class PrjIntakeFormRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  token!: string;

  @Column({ type: 'text', nullable: true })
  instructions!: string | null;

  @Column({ type: 'uuid', name: 'task_type_id' })
  taskTypeId!: string;

  @Column({ type: 'uuid', name: 'priority_id' })
  priorityId!: string;

  @Column({ type: 'uuid', name: 'status_id' })
  statusId!: string;

  @Column({ type: 'boolean' })
  active!: boolean;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'prj_intake_submissions' })
export class PrjIntakeSubmissionRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'form_id' })
  formId!: string;

  @Column({ type: 'uuid', name: 'task_id', nullable: true })
  taskId!: string | null;

  @Column({ type: 'text', name: 'submitter_name', nullable: true })
  submitterName!: string | null;

  @Column({ type: 'text', name: 'submitter_email', nullable: true })
  submitterEmail!: string | null;

  @Column({ type: 'text' })
  title!: string;

  @Column({ type: 'text', nullable: true })
  body!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'text', name: 'triage_status' })
  triageStatus!: 'new' | 'accepted' | 'declined';
}

@Entity({ name: 'prj_task_git_links' })
export class PrjTaskGitLinkRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'task_id' })
  taskId!: string;

  @Column({ type: 'text' })
  provider!: 'github' | 'gitlab' | 'bitbucket' | 'other';

  @Column({ type: 'text' })
  url!: string;

  @Column({ type: 'text', nullable: true })
  title!: string | null;

  @Column({ type: 'text', nullable: true })
  status!: string | null;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_task_comments' })
export class PrjTaskCommentRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'task_id' })
  taskId!: string;

  @Column({ type: 'uuid', name: 'author_id' })
  authorId!: string;

  @Column({ type: 'text' })
  body!: string;

  @Column({ type: 'uuid', array: true, name: 'mention_user_ids' })
  mentionUserIds!: string[];

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'edited_at', nullable: true })
  editedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}
