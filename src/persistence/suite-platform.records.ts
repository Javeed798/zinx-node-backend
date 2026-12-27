import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'crm_sites' })
export class CrmSiteRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ type: 'text' }) slug!: string;
  @Column({ type: 'boolean' }) published!: boolean;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'crm_site_pages' })
export class CrmSitePageRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'site_id' }) siteId!: string;
  @Column({ type: 'text' }) title!: string;
  @Column({ type: 'text' }) path!: string;
  @Column({ type: 'text' }) body!: string;
  @Column({ type: 'int' }) position!: number;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
}

@Entity({ name: 'crm_page_heat' })
export class CrmPageHeatRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'uuid', name: 'page_id' }) pageId!: string;
  @Column({ type: 'int' }) x!: number;
  @Column({ type: 'int' }) y!: number;
  @Column({ type: 'int', name: 'viewport_w' }) viewportW!: number;
  @Column({ type: 'int', name: 'viewport_h' }) viewportH!: number;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
}

@Entity({ name: 'crm_ab_tests' })
export class CrmAbTestRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ type: 'text', name: 'landing_slug' }) landingSlug!: string;
  @Column({ type: 'text', name: 'variant_a_headline' }) variantAHeadline!: string;
  @Column({ type: 'text', name: 'variant_a_body' }) variantABody!: string;
  @Column({ type: 'text', name: 'variant_b_headline' }) variantBHeadline!: string;
  @Column({ type: 'text', name: 'variant_b_body' }) variantBBody!: string;
  @Column({ type: 'text' }) status!: string;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'crm_ab_impressions' })
export class CrmAbImpressionRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'test_id' }) testId!: string;
  @Column({ type: 'text' }) variant!: string;
  @Column({ type: 'text', name: 'visitor_key' }) visitorKey!: string;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
}

@Entity({ name: 'crm_short_links' })
export class CrmShortLinkRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) code!: string;
  @Column({ type: 'text' }) label!: string;
  @Column({ type: 'text', name: 'target_url' }) targetUrl!: string;
  @Column({ type: 'int' }) clicks!: number;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'crm_domains' })
export class CrmDomainRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) hostname!: string;
  @Column({ type: 'text', name: 'target_path' }) targetPath!: string;
  @Column({ type: 'text' }) status!: string;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'core_vault_items' })
export class CoreVaultItemRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ type: 'text', nullable: true }) username!: string | null;
  @Column({ type: 'text', nullable: true }) url!: string | null;
  @Column({ type: 'text', name: 'secret_blob' }) secretBlob!: string;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_intranet_posts' })
export class WrkIntranetPostRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) title!: string;
  @Column({ type: 'text' }) body!: string;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_intranet_comments' })
export class WrkIntranetCommentRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'post_id' }) postId!: string;
  @Column({ type: 'text' }) body!: string;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
}

@Entity({ name: 'wrk_notebooks' })
export class WrkNotebookRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_notes' })
export class WrkNoteRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'notebook_id' }) notebookId!: string;
  @Column({ type: 'text' }) title!: string;
  @Column({ type: 'text' }) body!: string;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
}

@Entity({ name: 'wrk_sheets' })
export class WrkSheetRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'uuid', name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ type: 'uuid', name: 'created_by', nullable: true }) createdBy!: string | null;
  @Column({ type: 'timestamptz', name: 'created_at' }) createdAt!: Date;
  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true }) deletedAt!: Date | null;
}

@Entity({ name: 'wrk_sheet_cells' })
export class WrkSheetCellRecord {
  @PrimaryColumn('uuid') id!: string;
  @Column({ type: 'uuid', name: 'sheet_id' }) sheetId!: string;
  @Column({ type: 'int', name: 'row_index' }) rowIndex!: number;
  @Column({ type: 'int', name: 'col_index' }) colIndex!: number;
  @Column({ type: 'text' }) value!: string;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
}

@Entity({ name: 'svc_voice_settings' })
export class SvcVoiceSettingsRecord {
  @PrimaryColumn('uuid', { name: 'workspace_id' }) workspaceId!: string;
  @Column({ type: 'uuid', name: 'organization_id' }) organizationId!: string;
  @Column({ type: 'text', name: 'caller_id', nullable: true }) callerId!: string | null;
  @Column({ type: 'text', name: 'sip_uri', nullable: true }) sipUri!: string | null;
  @Column({ type: 'boolean', name: 'click_to_call' }) clickToCall!: boolean;
  @Column({ type: 'timestamptz', name: 'updated_at' }) updatedAt!: Date;
}
