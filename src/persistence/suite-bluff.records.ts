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

@Entity({ name: 'wrk_test_automation' })
export class WrkTestAutomationRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) suite!: string;
  @Column({ type: 'text' }) target!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_patches' })
export class SvcPatchRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) asset!: string;
  @Column({ type: 'text' }) patch!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'fin_cloud_cost' })
export class FinCloudCostRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) provider!: string;
  @Column({ type: 'text' }) amount!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'ins_digital_risk' })
export class InsDigitalRiskRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) subject!: string;
  @Column({ type: 'text' }) score!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'peo_saas_inventory' })
export class PeoSaasInventoryRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) app!: string;
  @Column({ type: 'text' }) seats!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_ssl_certificates' })
export class WrkSslCertificateRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) domain!: string;
  @Column({ type: 'text' }) expiry!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_vulnerabilities' })
export class SvcVulnerabilityRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) asset!: string;
  @Column({ type: 'text' }) finding!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'ins_data_quality' })
export class InsDataQualityRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) dataset!: string;
  @Column({ type: 'text' }) rule!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'ins_sample_data' })
export class InsSampleDataRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) dataset!: string;
  @Column({ type: 'text' }) volume!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}
