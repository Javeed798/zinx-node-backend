import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'crm_lead_forms' })
export class CrmLeadFormRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'uuid', name: 'public_token' })
  publicToken!: string;

  @Column({ type: 'boolean' })
  enabled!: boolean;

  @Column({ type: 'text', name: 'default_source', nullable: true })
  defaultSource!: string | null;

  @Column({ type: 'jsonb' })
  fields!: Array<{ key: string; label: string; type: 'text' | 'textarea'; required: boolean }>;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;

}
