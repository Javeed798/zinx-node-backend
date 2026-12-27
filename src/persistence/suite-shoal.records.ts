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

@Entity({ name: 'mfg_iot' })
export class MfgIotRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) asset!: string;
  @Column({ type: 'text' }) reading!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'ins_embedded' })
export class InsEmbeddedRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) board!: string;
  @Column({ type: 'text' }) source!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'crm_care_plans' })
export class CrmCarePlanRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) patient!: string;
  @Column({ type: 'text' }) plan!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'scm_van_stock' })
export class ScmVanStockRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) van!: string;
  @Column({ type: 'text' }) item!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'scm_partner_fulfillment' })
export class ScmPartnerFulfillmentRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) partner!: string;
  @Column({ type: 'text', name: 'order_ref' }) orderRef!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'shp_marketplace' })
export class ShpMarketplaceRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) channel!: string;
  @Column({ type: 'text' }) listing!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'peo_privileged_access' })
export class PeoPrivilegedAccessRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) person!: string;
  @Column({ type: 'text' }) privilege!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'peo_phishing' })
export class PeoPhishingRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) campaign!: string;
  @Column({ type: 'text' }) audience!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_backups' })
export class WrkBackupRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) dataset!: string;
  @Column({ type: 'text' }) target!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}
