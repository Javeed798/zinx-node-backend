import { AuthOtpRecord } from '../persistence/auth-otp.record.js';
import { AutomationCredentialRecord } from '../persistence/automation-credential.record.js';
import { AutomationDataRowRecord } from '../persistence/automation-data-row.record.js';
import { AutomationDataTableRecord } from '../persistence/automation-data-table.record.js';
import { AutomationWorkflowFolderRecord } from '../persistence/automation-workflow-folder.record.js';
import { AutomationWorkflowRecord } from '../persistence/automation-workflow.record.js';
import { AutomationWorkflowTagRecord } from '../persistence/automation-workflow-tag.record.js';
import { AutomationWorkflowVersionRecord } from '../persistence/automation-workflow-version.record.js';
import {
  AutomationAlertEventRecord,
  AutomationAlertPolicyRecord,
  AutomationApiKeyRecord,
  AutomationCommentRecord,
  AutomationCustomConnectorRecord,
  AutomationDeadLetterRecord,
  AutomationDeploymentRecord,
  AutomationEnvironmentRecord,
  AutomationOpsSettingsRecord,
  AutomationPinDataRecord,
  AutomationPublishRequestRecord,
  AutomationSnippetRecord,
  AutomationWebhookGuardRecord,
} from '../persistence/automation-ops.records.js';
import {
  AutomationEvalCaseRecord,
  AutomationEvalDatasetRecord,
  AutomationEvalRunRecord,
  AutomationRunJobRecord,
  AutomationWaitTokenRecord,
} from '../persistence/automation-scale.records.js';
import { CfgOptionRecord } from '../persistence/cfg-option.record.js';
import { CrmCampaignRecord } from '../persistence/crm-campaign.record.js';
import { CrmCompanyRecord } from '../persistence/crm-company.record.js';
import { CrmContactRecord } from '../persistence/crm-contact.record.js';
import { CrmImportJobRecord } from '../persistence/crm-import-job.record.js';
import { CrmIndustryRecord } from '../persistence/crm-industry.record.js';
import { CrmInvoiceRecord } from '../persistence/crm-invoice.record.js';
import { CrmLeadAssignmentRuleRecord } from '../persistence/crm-lead-assignment-rule.record.js';
import { CrmLeadFormRecord } from '../persistence/crm-lead-form.record.js';
import { CrmLeadSourceRecord } from '../persistence/crm-lead-source.record.js';
import { CrmPipelineRecord } from '../persistence/crm-pipeline.record.js';
import { CrmPipelineStageRecord } from '../persistence/crm-pipeline-stage.record.js';
import { CrmQuoteRecord } from '../persistence/crm-quote.record.js';
import { DocAssetRecord } from '../persistence/doc-asset.record.js';
import { DocFolderRecord } from '../persistence/doc-folder.record.js';
import { InvitationRecord } from '../persistence/invitation.record.js';
import { InvitationWorkspaceRecord } from '../persistence/invitation-workspace.record.js';
import { MemberRecord } from '../persistence/member.record.js';
import { NavNodeRecord } from '../persistence/nav-node.record.js';
import { OrganizationRecord } from '../persistence/organization.record.js';
import { PeoEmployeeRecord } from '../persistence/peo-employee.record.js';
import { PeoLeaveRequestRecord } from '../persistence/peo-leave-request.record.js';
import { PeoLocationRecord } from '../persistence/peo-location.record.js';
import { PeoWorkflowTemplateRecord } from '../persistence/peo-workflow-template.record.js';
import { PeoWorkflowTemplateTaskRecord } from '../persistence/peo-workflow-template-task.record.js';
import { ProjectInvitationRecord } from '../persistence/project-invitation.record.js';
import { ProjectMemberRecord } from '../persistence/project-member.record.js';
import { ProjectNotificationRecord } from '../persistence/project-notification.record.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { ProjectTaskCheckRecord } from '../persistence/project-task-check.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import { PrjSprintRecord } from '../persistence/prj-sprint.record.js';
import {
  PrjIntakeFormRecord,
  PrjIntakeSubmissionRecord,
  PrjLabelRecord,
  PrjReleaseRecord,
  PrjReleaseTaskRecord,
  PrjSavedViewRecord,
  PrjSprintSnapshotRecord,
  PrjTaskAssigneeRecord,
  PrjTaskCommentRecord,
  PrjTaskGitLinkRecord,
  PrjTaskLabelRecord,
  PrjTaskLinkRecord,
  PrjTaskRecurrenceRecord,
  PrjTaskTemplateRecord,
  PrjTaskWatcherRecord,
} from '../persistence/work-capability.records.js';
import {
  CrmDealRecord,
  PeoTimesheetEntryRecord,
  PeoTimesheetRecord,
  PrjGoalProjectRecord,
  PrjGitHookRecord,
  PrjGoalRecord,
  PrjPortfolioProjectRecord,
  PrjPortfolioRecord,
  PrjProjectPortalRecord,
  PrjTaskAttachmentRecord,
  PrjTaskTimerRecord,
  StorageFileRecord,
} from '../persistence/work-planning.records.js';
import {
  PrjGuestInviteRecord,
  PrjRaidItemRecord,
  PrjStatusUpdateRecord,
  PrjWorkAlertRecord,
  PrjWorkRuleRecord,
} from '../persistence/work-pmo.records.js';
import {
  PrjBaselineRecord,
  PrjBaselineTaskRecord,
  PrjChangeRequestRecord,
  PrjCharterRecord,
  PrjLessonRecord,
  PrjMeetingActionRecord,
  PrjMeetingRecord,
  PrjRaciRecord,
  PrjStageGateRecord,
  PrjStakeholderRecord,
} from '../persistence/work-pmo-control.records.js';
import {
  PrjBenefitRecord,
  PrjCloseoutRecord,
  PrjCrossDepRecord,
  PrjHolidayRecord
} from '../persistence/work-pmo-operate.records.js';
import {
  PrjCompanyLinkRecord,
  PrjCutoverRecord,
  PrjCutoverStepRecord,
  PrjFreezeWindowRecord,
  PrjQualityItemRecord,
  PrjResourceRequestRecord,
  SvcTicketRecord,
} from '../persistence/work-pmo-delivery.records.js';
import { RoleNavGrantRecord } from '../persistence/role-nav-grant.record.js';
import { RoleRecord } from '../persistence/role.record.js';
import { SessionRecord } from '../persistence/session.record.js';
import { TeamInvitationRecord } from '../persistence/team-invitation.record.js';
import { TeamMemberRecord } from '../persistence/team-member.record.js';
import { TeamRecord } from '../persistence/team.record.js';
import { UserNavGrantRecord } from '../persistence/user-nav-grant.record.js';
import { UserRoleRecord } from '../persistence/user-role.record.js';
import { UserRecord } from '../persistence/user.record.js';
import { WhiteboardFacilitationRecord } from '../persistence/whiteboard-facilitation.record.js';
import { WhiteboardRecord } from '../persistence/whiteboard.record.js';
import { WhiteboardVideoSessionRecord } from '../persistence/whiteboard-video-session.record.js';
import { WorkspaceChatChannelMemberRecord } from '../persistence/workspace-chat-channel-member.record.js';
import { WorkspaceChatChannelRecord } from '../persistence/workspace-chat-channel.record.js';
import { WorkspaceChatDraftRecord } from '../persistence/workspace-chat-draft.record.js';
import { WorkspaceChatMessageRecord } from '../persistence/workspace-chat-message.record.js';
import { WorkspaceChatSavedMessageRecord } from '../persistence/workspace-chat-saved-message.record.js';
import { WorkspaceProductRecord } from '../persistence/workspace-product.record.js';
import { WorkspaceRecord } from '../persistence/workspace.record.js';
import { ScmBinReplenishmentRuleRecord } from '../persistence/scm-bin-replenishment-rule.record.js';
import { ScmCrossDockAllocationRecord } from '../persistence/scm-cross-dock-allocation.record.js';
import { ScmCrossDockSettingsRecord } from '../persistence/scm-cross-dock-settings.record.js';
import {
  SlsBillingScheduleRecord,
  SlsCollectionCaseRecord,
  SlsCollectionEventRecord,
  SlsContractLineRecord,
  SlsContractRecord,
  SlsDeskSettingsRecord,
  SlsPortalLinkRecord,
  SlsPromotionRecord,
  SlsShippingMethodRecord,
  SlsStandingOrderLineRecord,
  SlsStandingOrderRecord,
  SlsTerritoryCustomerRecord,
  SlsTerritoryRecord,
} from '../persistence/sales-desk.records.js';
import {
  SlsReorderRequestRecord
} from '../persistence/sales-commercial.records.js';
import {
  FinAccountRecItemRecord,
  FinAccountRecRecord,
  FinAllocationRuleRecord,
  FinAllocationRunRecord,
  FinAllocationTargetRecord,
  FinControlSettingsRecord,
  FinCreditLimitRecord,
  FinDunningNoticeRecord,
  FinDunningRunRecord,
  FinFaDepreciationRecord,
  FinFixedAssetRecord,
  FinFluxNoteRecord,
  FinIcMatchRecord,
  FinJournalApprovalRecord,
  FinLeasePeriodRecord,
  FinLeaseRecord,
  FinProvisionRecord,
  FinSavedReportRecord,
  FinScheduleLineRecord,
  FinScheduleRecord,
  FinTaxCodeRecord,
  FinTaxReturnRecord,
  FinYearEndRunRecord,
} from '../persistence/finance-control.records.js';
import { ScmWarehouseTaskRecord } from '../persistence/scm-warehouse-task.record.js';
import { ScmZoneOperatorRecord } from '../persistence/scm-zone-operator.record.js';
import {
  CrmLandingPageRecord
} from '../persistence/growth.records.js';
import {
  CrmLegalContractRecord
} from '../persistence/suite-channels.records.js';
import {
  CrmAttributionRecord,
  CrmAudienceRecord,
  CrmChurnRiskRecord,
  CrmProposalRecord,
  CrmRenewalRecord
} from '../persistence/suite-retain.records.js';
import {
  CrmDiscountRecord,
  CrmNpsRecord,
  CrmPackageRecord,
  CrmPriceBookRecord,
  CrmTemplateRecord,
  CrmTerritoryRecord,
  CrmUpsellRecord
} from '../persistence/suite-operate.records.js';
import {
  CrmCallLogRecord,
  CrmCategoryRecord,
  CrmScoringRuleRecord
} from '../persistence/suite-settle.records.js';
import {
  CrmCustomFieldRecord,
  CrmEmailLogRecord,
  CrmSavedReportRecord,
  CrmSchedulerSlotRecord
} from '../persistence/suite-advance.records.js';
import {
  CrmCampaignReportRecord,
  CrmConversationRecord
} from '../persistence/suite-unify.records.js';

export const PERSISTENCE_ENTITIES = [
  UserRecord,
  OrganizationRecord,
  WorkspaceRecord,
  MemberRecord,
  SessionRecord,
  AuthOtpRecord,
  RoleRecord,
  UserRoleRecord,
  NavNodeRecord,
  RoleNavGrantRecord,
  UserNavGrantRecord,
  InvitationRecord,
  InvitationWorkspaceRecord,
  AutomationWorkflowRecord,
  AutomationCredentialRecord,
  AutomationDataTableRecord,
  AutomationDataRowRecord,
  AutomationWorkflowFolderRecord,
  AutomationWorkflowTagRecord,
  AutomationWorkflowVersionRecord,
  AutomationOpsSettingsRecord,
  AutomationEnvironmentRecord,
  AutomationDeploymentRecord,
  AutomationWebhookGuardRecord,
  AutomationDeadLetterRecord,
  AutomationAlertPolicyRecord,
  AutomationAlertEventRecord,
  AutomationSnippetRecord,
  AutomationCustomConnectorRecord,
  AutomationPinDataRecord,
  AutomationCommentRecord,
  AutomationApiKeyRecord,
  AutomationPublishRequestRecord,
  AutomationEvalDatasetRecord,
  AutomationEvalCaseRecord,
  AutomationEvalRunRecord,
  AutomationRunJobRecord,
  AutomationWaitTokenRecord,
  CrmContactRecord,
  CrmCompanyRecord,
  CrmQuoteRecord,
  CrmCampaignRecord,
  CrmInvoiceRecord,
  CrmLeadAssignmentRuleRecord,
  CrmLeadFormRecord,
  CrmIndustryRecord,
  CrmLeadSourceRecord,
  CrmPipelineRecord,
  CrmPipelineStageRecord,
  CrmImportJobRecord,
  DocFolderRecord,
  DocAssetRecord,
  CfgOptionRecord,
  PeoEmployeeRecord,
  PeoLeaveRequestRecord,
  PeoWorkflowTemplateRecord,
  PeoWorkflowTemplateTaskRecord,
  PeoLocationRecord,
  ProjectRecord,
  ProjectMemberRecord,
  ProjectInvitationRecord,
  ProjectNotificationRecord,
  ProjectTaskRecord,
  ProjectTaskCheckRecord,
  PrjSprintRecord,
  PrjLabelRecord,
  PrjTaskAssigneeRecord,
  PrjTaskLabelRecord,
  PrjTaskWatcherRecord,
  PrjTaskLinkRecord,
  PrjTaskTemplateRecord,
  PrjTaskRecurrenceRecord,
  PrjReleaseRecord,
  PrjReleaseTaskRecord,
  PrjSprintSnapshotRecord,
  PrjSavedViewRecord,
  PrjIntakeFormRecord,
  PrjIntakeSubmissionRecord,
  PrjTaskGitLinkRecord,
  PrjTaskCommentRecord,
  CrmDealRecord,
  PeoTimesheetRecord,
  PeoTimesheetEntryRecord,
  PrjGoalRecord,
  PrjGoalProjectRecord,
  PrjPortfolioRecord,
  PrjPortfolioProjectRecord,
  PrjTaskTimerRecord,
  PrjProjectPortalRecord,
  PrjTaskAttachmentRecord,
  StorageFileRecord,
  PrjGitHookRecord,
  PrjRaidItemRecord,
  PrjStatusUpdateRecord,
  PrjWorkRuleRecord,
  PrjWorkAlertRecord,
  PrjGuestInviteRecord,
  PrjBaselineRecord,
  PrjBaselineTaskRecord,
  PrjChangeRequestRecord,
  PrjCharterRecord,
  PrjRaciRecord,
  PrjStakeholderRecord,
  PrjMeetingRecord,
  PrjMeetingActionRecord,
  PrjLessonRecord,
  PrjStageGateRecord,
  PrjBenefitRecord,
  PrjCloseoutRecord,
  PrjCrossDepRecord,
  PrjHolidayRecord,
  PrjFreezeWindowRecord,
  PrjCutoverRecord,
  PrjCutoverStepRecord,
  PrjCompanyLinkRecord,
  PrjResourceRequestRecord,
  PrjQualityItemRecord,
  SvcTicketRecord,
  TeamRecord,
  TeamMemberRecord,
  TeamInvitationRecord,
  WhiteboardRecord,
  WhiteboardFacilitationRecord,
  WhiteboardVideoSessionRecord,
  WorkspaceChatChannelRecord,
  WorkspaceChatChannelMemberRecord,
  WorkspaceChatMessageRecord,
  WorkspaceChatSavedMessageRecord,
  WorkspaceChatDraftRecord,
  WorkspaceProductRecord,
  ScmWarehouseTaskRecord,
  ScmZoneOperatorRecord,
  ScmBinReplenishmentRuleRecord,
  ScmCrossDockAllocationRecord,
  ScmCrossDockSettingsRecord,
  SlsDeskSettingsRecord,
  SlsContractRecord,
  SlsContractLineRecord,
  SlsPromotionRecord,
  SlsCollectionCaseRecord,
  SlsCollectionEventRecord,
  SlsShippingMethodRecord,
  SlsTerritoryRecord,
  SlsTerritoryCustomerRecord,
  SlsBillingScheduleRecord,
  SlsStandingOrderRecord,
  SlsStandingOrderLineRecord,
  SlsPortalLinkRecord,
  SlsReorderRequestRecord,
  FinControlSettingsRecord,
  FinFixedAssetRecord,
  FinFaDepreciationRecord,
  FinTaxCodeRecord,
  FinTaxReturnRecord,
  FinAccountRecRecord,
  FinAccountRecItemRecord,
  FinAllocationRuleRecord,
  FinAllocationTargetRecord,
  FinAllocationRunRecord,
  FinScheduleRecord,
  FinScheduleLineRecord,
  FinJournalApprovalRecord,
  FinYearEndRunRecord,
  FinFluxNoteRecord,
  FinCreditLimitRecord,
  FinDunningRunRecord,
  FinDunningNoticeRecord,
  FinLeaseRecord,
  FinLeasePeriodRecord,
  FinProvisionRecord,
  FinSavedReportRecord,
  FinIcMatchRecord,
  CrmLandingPageRecord,
  CrmLegalContractRecord,
  CrmAudienceRecord,
  CrmAttributionRecord,
  CrmProposalRecord,
  CrmRenewalRecord,
  CrmChurnRiskRecord,
  CrmPriceBookRecord,
  CrmPackageRecord,
  CrmDiscountRecord,
  CrmTemplateRecord,
  CrmTerritoryRecord,
  CrmUpsellRecord,
  CrmNpsRecord,
  CrmCallLogRecord,
  CrmScoringRuleRecord,
  CrmCategoryRecord,
  CrmCustomFieldRecord,
  CrmEmailLogRecord,
  CrmSchedulerSlotRecord,
  CrmSavedReportRecord,
  CrmConversationRecord,
  CrmCampaignReportRecord
] as const;
