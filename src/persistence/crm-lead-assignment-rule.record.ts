import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'crm_lead_assignment_rules' })
export class CrmLeadAssignmentRuleRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'boolean' })
  enabled!: boolean;

  @Column({ type: 'int', name: 'sort_order' })
  sortOrder!: number;

  @Column({ type: 'uuid', name: 'lead_source_id', nullable: true })
  leadSourceId!: string | null;

  @Column({ type: 'text', name: 'match_source', nullable: true })
  matchSource!: string | null;

  @Column({ type: 'text' })
  strategy!: string;

  @Column({ type: 'uuid', name: 'assign_user_ids', array: true })
  assignUserIds!: string[];

  @Column({ type: 'int', name: 'round_robin_cursor' })
  roundRobinCursor!: number;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;

}
