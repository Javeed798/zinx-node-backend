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

@Entity({ name: 'crm_duplicates' })
export class CrmDuplicateRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text', name: 'match_key' }) matchKey!: string;
  @Column({ type: 'text', name: 'record_name' }) recordName!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'crm_account_hierarchy' })
export class CrmAccountHierarchyRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) parent!: string;
  @Column({ type: 'text' }) child!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'crm_field_history' })
export class CrmFieldHistoryRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text', name: 'record_ref' }) recordRef!: string;
  @Column({ type: 'text', name: 'field_name' }) fieldName!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'crm_wealth' })
export class CrmWealthRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) household!: string;
  @Column({ type: 'text' }) advisor!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'svc_swarming' })
export class SvcSwarmingRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text', name: 'ticket_ref' }) ticketRef!: string;
  @Column({ type: 'text' }) member!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'fin_tax_provision' })
export class FinTaxProvisionRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) period!: string;
  @Column({ type: 'text', name: 'tax_name' }) taxName!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'fin_electronic_payments' })
export class FinElectronicPaymentRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text', name: 'payment_ref' }) paymentRef!: string;
  @Column({ type: 'text' }) bank!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'shp_merchandising' })
export class ShpMerchandisingRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) assortment!: string;
  @Column({ type: 'text', name: 'store_name' }) storeName!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'ins_customer_voice' })
export class InsCustomerVoiceRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) survey!: string;
  @Column({ type: 'text' }) audience!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'peo_identity_access' })
export class PeoIdentityAccessRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) person!: string;
  @Column({ type: 'text' }) policy!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'mfg_master_planning' })
export class MfgMasterPlanningRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text', name: 'plan_name' }) planName!: string;
  @Column({ type: 'text' }) horizon!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'sls_partner_commissions' })
export class SlsPartnerCommissionRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) partner!: string;
  @Column({ type: 'text' }) payout!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}
