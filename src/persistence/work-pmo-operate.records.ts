import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_benefits' })
export class PrjBenefitRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'uuid', name: 'goal_id', nullable: true })
  goalId!: string | null;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  metric!: string;

  @Column({ type: 'text', nullable: true })
  unit!: string | null;

  @Column({ type: 'numeric', nullable: true })
  baseline!: string | null;

  @Column({ type: 'numeric', nullable: true })
  target!: string | null;

  @Column({ type: 'numeric', nullable: true })
  actual!: string | null;

  @Column({ type: 'text' })
  status!: 'planned' | 'tracking' | 'realized' | 'missed';

  @Column({ type: 'date', name: 'due_on', nullable: true })
  dueOn!: string | null;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'prj_closeouts' })
export class PrjCloseoutRecord {
  @PrimaryColumn('uuid', { name: 'project_id' })
  projectId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  status!: 'open' | 'ready' | 'closed';

  @Column({ type: 'text', nullable: true })
  handover!: string | null;

  @Column({ type: 'uuid', name: 'closed_by', nullable: true })
  closedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'closed_at', nullable: true })
  closedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'prj_watchlist' })
export class PrjWatchlistRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  kind!: 'project' | 'task';

  @Column({ type: 'uuid', name: 'target_id' })
  targetId!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_task_scores' })
export class PrjTaskScoreRecord {
  @PrimaryColumn('uuid', { name: 'task_id' })
  taskId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'smallint', name: 'business_value' })
  businessValue!: number;

  @Column({ type: 'smallint', name: 'time_criticality' })
  timeCriticality!: number;

  @Column({ type: 'smallint', name: 'risk_reduction' })
  riskReduction!: number;

  @Column({ type: 'smallint', name: 'job_size' })
  jobSize!: number;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'prj_cross_deps' })
export class PrjCrossDepRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'from_project_id' })
  fromProjectId!: string;

  @Column({ type: 'uuid', name: 'to_project_id' })
  toProjectId!: string;

  @Column({ type: 'uuid', name: 'from_task_id', nullable: true })
  fromTaskId!: string | null;

  @Column({ type: 'uuid', name: 'to_task_id', nullable: true })
  toTaskId!: string | null;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @Column({ type: 'text' })
  status!: 'open' | 'cleared';

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_holidays' })
export class PrjHolidayRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'date', name: 'holiday_on' })
  holidayOn!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
