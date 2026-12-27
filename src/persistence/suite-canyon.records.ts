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

@Entity({ name: 'crm_domain_registrations' })
export class CrmDomainRegistrationRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) domain!: string;
  @Column({ type: 'text' }) registrar!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_formulas' })
export class WrkFormulaRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) compound!: string;
  @Column({ type: 'text' }) structure!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_messaging' })
export class WrkMessagingRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) channel!: string;
  @Column({ type: 'text' }) recipient!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'crm_connections' })
export class CrmConnectionRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) contact!: string;
  @Column({ type: 'text' }) company!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'peo_secure_coding' })
export class PeoSecureCodingRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) course!: string;
  @Column({ type: 'text' }) audience!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'peo_academic' })
export class PeoAcademicRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) course!: string;
  @Column({ type: 'text' }) cohort!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'fin_formation' })
export class FinFormationRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text', name: 'entity_name' }) entityName!: string;
  @Column({ type: 'text' }) jurisdiction!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_mail_archive' })
export class WrkMailArchiveRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column(c.organizationId) organizationId!: string;
  @Column(c.workspaceId) workspaceId!: string;
  @Column({ type: 'text' }) mailbox!: string;
  @Column({ type: 'text' }) retention!: string;
  @Column({ type: 'text' }) status!: string;
  @Column(c.createdBy) createdBy!: string | null;
  @Column(c.createdAt) createdAt!: Date;
  @Column(c.updatedAt) updatedAt!: Date;
  @Column(c.deletedAt) deletedAt!: Date | null;
}
