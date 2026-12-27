import { Column, Entity, PrimaryColumn } from 'typeorm';

function cols() {
  return {
    organizationId: { type: 'uuid' as const, name: 'organization_id' },
    workspaceId: { type: 'uuid' as const, name: 'workspace_id' },
    createdBy: { type: 'uuid' as const, name: 'created_by', nullable: true },
    createdAt: { type: 'timestamptz' as const, name: 'created_at' },
    updatedAt: { type: 'timestamptz' as const, name: 'updated_at' },
    deletedAt: { type: 'timestamptz' as const, name: 'deleted_at', nullable: true },
  };
}

const c = cols();

@Entity({ name: 'svc_mdm' })
export class SvcMdmRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) device!: string;
  @Column({ type: 'text' }) policy!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_browser_controls' })
export class SvcBrowserControlRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) profile!: string;
  @Column({ type: 'text' }) rule!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_siem_events' })
export class SvcSiemEventRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) source!: string;
  @Column({ type: 'text' }) event!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_device_health' })
export class SvcDeviceHealthRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) device!: string;
  @Column({ type: 'text' }) score!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_it_alerts' })
export class SvcItAlertRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) source!: string;
  @Column({ type: 'text' }) alert!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_observability' })
export class SvcObservabilityRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) target!: string;
  @Column({ type: 'text' }) metric!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_admin_lookup' })
export class WrkAdminLookupRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) lookup!: string;
  @Column({ type: 'text' }) resource!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'peo_access_reviews' })
export class PeoAccessReviewRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) person!: string;
  @Column({ type: 'text' }) entitlement!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'ins_app_analytics' })
export class InsAppAnalyticsRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) app!: string;
  @Column({ type: 'text' }) event!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}
