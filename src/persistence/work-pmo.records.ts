import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_raid_items' })
export class PrjRaidItemRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'text' })
  kind!: 'risk' | 'assumption' | 'issue' | 'dependency' | 'decision';

  @Column({ type: 'text' })
  title!: string;

  @Column({ type: 'text', nullable: true })
  detail!: string | null;

  @Column({ type: 'text' })
  status!: 'open' | 'watching' | 'mitigating' | 'closed';

  @Column({ type: 'text' })
  severity!: 'low' | 'medium' | 'high' | 'critical';

  @Column({ type: 'smallint' })
  probability!: number;

  @Column({ type: 'smallint' })
  impact!: number;

  @Column({ type: 'text', name: 'response_strategy', nullable: true })
  responseStrategy!: 'avoid' | 'mitigate' | 'transfer' | 'accept' | null;

  @Column({ type: 'smallint', name: 'residual_probability', nullable: true })
  residualProbability!: number | null;

  @Column({ type: 'smallint', name: 'residual_impact', nullable: true })
  residualImpact!: number | null;

  @Column({ type: 'text', name: 'response_note', nullable: true })
  responseNote!: string | null;

  @Column({ type: 'date', name: 'sla_due_on', nullable: true })
  slaDueOn!: string | null;

  @Column({ type: 'uuid', name: 'owner_user_id', nullable: true })
  ownerUserId!: string | null;

  @Column({ type: 'date', name: 'due_on', nullable: true })
  dueOn!: string | null;

  @Column({ type: 'uuid', name: 'linked_task_id', nullable: true })
  linkedTaskId!: string | null;

  @Column({ type: 'uuid', name: 'linked_deal_id', nullable: true })
  linkedDealId!: string | null;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'prj_status_updates' })
export class PrjStatusUpdateRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'text' })
  health!: 'on_track' | 'at_risk' | 'off_track';

  @Column({ type: 'text' })
  summary!: string;

  @Column({ type: 'text', nullable: true })
  accomplishments!: string | null;

  @Column({ type: 'text', nullable: true })
  blockers!: string | null;

  @Column({ type: 'text', name: 'next_steps', nullable: true })
  nextSteps!: string | null;

  @Column({ type: 'uuid', name: 'created_by' })
  createdBy!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_work_rules' })
export class PrjWorkRuleRecord {
  @PrimaryColumn('uuid', { name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'boolean', name: 'overdue_alerts' })
  overdueAlerts!: boolean;

  @Column({ type: 'boolean', name: 'sprint_close' })
  sprintClose!: boolean;

  @Column({ type: 'boolean', name: 'invoice_ready' })
  invoiceReady!: boolean;

  @Column({ type: 'boolean', name: 'health_from_slip' })
  healthFromSlip!: boolean;

  @Column({ type: 'boolean', name: 'stale_updates' })
  staleUpdates!: boolean;

  @Column({ type: 'boolean', name: 'escalate_raid' })
  escalateRaid!: boolean;

  @Column({ type: 'int', name: 'stale_days' })
  staleDays!: number;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'prj_work_alerts' })
export class PrjWorkAlertRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  kind!:
    | 'overdue'
    | 'sprint_ended'
    | 'invoice_ready'
    | 'health_slip'
    | 'leave_conflict'
    | 'stale_update'
    | 'raid_escalate'
    | 'baseline_slip'
    | 'change_pending'
    | 'gate_failed';

  @Column({ type: 'text', name: 'dedupe_key' })
  dedupeKey!: string;

  @Column({ type: 'text' })
  title!: string;

  @Column({ type: 'text', nullable: true })
  body!: string | null;

  @Column({ type: 'uuid', name: 'project_id', nullable: true })
  projectId!: string | null;

  @Column({ type: 'uuid', name: 'task_id', nullable: true })
  taskId!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'prj_guest_invites' })
export class PrjGuestInviteRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'text' })
  email!: string;

  @Column({ type: 'text' })
  role!: 'member' | 'viewer';

  @Column({ type: 'text' })
  token!: string;

  @Column({ type: 'text' })
  status!: 'pending' | 'accepted' | 'revoked';

  @Column({ type: 'uuid', name: 'user_id', nullable: true })
  userId!: string | null;

  @Column({ type: 'uuid', name: 'invited_by' })
  invitedBy!: string;

  @Column({ type: 'timestamptz', name: 'expires_at' })
  expiresAt!: Date;

  @Column({ type: 'timestamptz', name: 'accepted_at', nullable: true })
  acceptedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
