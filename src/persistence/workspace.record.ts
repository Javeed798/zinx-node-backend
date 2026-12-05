import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'core_workspaces' })
export class WorkspaceRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id', nullable: true })
  organizationId!: string | null;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'boolean', name: 'is_default' })
  isDefault!: boolean;

  @Column({ type: 'text' })
  timezone!: string;

  @Column({ type: 'text' })
  locale!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'text', nullable: true })
  industry!: string | null;

  @Column({ type: 'text', name: 'company_size', nullable: true })
  companySize!: string | null;

  @Column({ type: 'jsonb', default: {} })
  preferences!: {
    inviteMembers: boolean;
    guestAccess: boolean;
    welcomeTips: boolean;
    discoverable: boolean;
    emailNotifications: boolean;
    autosaveDocs: boolean;
  };

  @Column({ type: 'int' })
  version!: number;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}
