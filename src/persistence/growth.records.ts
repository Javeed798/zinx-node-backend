import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'crm_landing_pages' })
export class CrmLandingPageRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'text' })
  headline!: string;

  @Column({ type: 'text' })
  body!: string;

  @Column({ type: 'text', name: 'cta_label', nullable: true })
  ctaLabel!: string | null;

  @Column({ type: 'text', name: 'cta_href', nullable: true })
  ctaHref!: string | null;

  @Column({ type: 'boolean' })
  published!: boolean;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}
