import { DataSource } from 'typeorm';

import type { AppConfig } from '../config/app-config.js';
import { PERSISTENCE_ENTITIES } from './entities.js';
import { InitCore1740000000000 } from './migrations/1740000000000-init-core.js';
import { Organization1740000001000 } from './migrations/1740000001000-organization.js';
import { UserLastWorkspace1740000002000 } from './migrations/1740000002000-user-last-workspace.js';
import { RolesInvitesPlatform1740000003000 } from './migrations/1740000003000-roles-invites-platform.js';
import { PlatformRoles1740000004000 } from './migrations/1740000004000-platform-roles.js';
import { PlatformOutbox1740000005000 } from './migrations/1740000005000-platform-outbox.js';
import { Projects1740000006000 } from './migrations/1740000006000-projects.js';
import { Options1740000007000 } from './migrations/1740000007000-options.js';
import { Tasks1740000008000 } from './migrations/1740000008000-tasks.js';
import { Docs1740000009000 } from './migrations/1740000009000-docs.js';
import { DocEditor1740000009100 } from './migrations/1740000009100-doc-editor.js';
import { WorkspaceSettings1740000009200 } from './migrations/1740000009200-workspace-settings.js';
import { Teams1740000009300 } from './migrations/1740000009300-teams.js';
import { PeopleCore1740000010000 } from './migrations/1740000010000-people-core.js';
import { PeopleWorkflows1740000010300 } from './migrations/1740000010300-people-workflows.js';
import { PeopleExtended1740000010400 } from './migrations/1740000010400-people-extended.js';
import { PeopleLeave1740000010100 } from './migrations/1740000010100-people-leave.js';
import { PeopleTime1740000010200 } from './migrations/1740000010200-people-time.js';
import { EmployeeProvisioning1740000010500 } from './migrations/1740000010500-employee-provisioning.js';
import { Sprints1740000010600 } from './migrations/1740000010600-sprints.js';
import { OptionLifecycle1740000010700 } from './migrations/1740000010700-option-lifecycle.js';
import { ManpowerPlanning1740000010800 } from './migrations/1740000010800-manpower-planning.js';
import { WorkspaceSettingsProfile1740000010900 } from './migrations/1740000010900-workspace-settings-profile.js';
import { WorkspaceSettingsOps1740000011000 } from './migrations/1740000011000-workspace-settings-ops.js';
import { TaskCustomFields1740000011100 } from './migrations/1740000011100-task-custom-fields.js';
import { WorkCalendar1740000011200 } from './migrations/1740000011200-work-calendar.js';
import { CrmCore1740000011300 } from './migrations/1740000011300-crm-core.js';
import { CrmContactsExtended1740000011400 } from './migrations/1740000011400-crm-contacts-extended.js';
import { CrmFoundationPhase11740000011500 } from './migrations/1740000011500-crm-foundation-phase1.js';
import { CrmCompanyDescription1740000011600 } from './migrations/1740000011600-crm-company-description.js';
import { WorkWhiteboards1740000011700 } from './migrations/1740000011700-work-whiteboards.js';
import { WorkWhiteboardFolders1740000011800 } from './migrations/1740000011800-work-whiteboard-folders.js';
import { NexusWhiteboards1740000011900 } from './migrations/1740000011900-nexus-whiteboards.js';
import { WhiteboardKinds1740000012000 } from './migrations/1740000012000-whiteboard-kinds.js';
import { WorkspaceChat1740000012100 } from './migrations/1740000012100-workspace-chat.js';
import { WorkspaceStorageFiles1740000012200 } from './migrations/1740000012200-workspace-storage-files.js';
import { WorkspaceChatTeams1740000012300 } from './migrations/1740000012300-workspace-chat-teams.js';
import { TaskCommentsAttachments1740000012400 } from './migrations/1740000012400-task-comments-attachments.js';
import { CrmJourneyExtensions1740000012500 } from './migrations/1740000012500-crm-journey-extensions.js';
import { CrmSuccessInvoices1740000012600 } from './migrations/1740000012600-crm-success-invoices.js';
import { CrmCampaigns1740000012700 } from './migrations/1740000012700-crm-campaigns.js';
import { CrmAssignmentRules1740000012800 } from './migrations/1740000012800-crm-assignment-rules.js';
import { AutomationsCore1740000012900 } from './migrations/1740000012900-automations-core.js';
import { AutomationUsageLimits1740000013200 } from './migrations/1740000013200-automation-usage-limits.js';
import { AutomationWaitingExecutions1740000013300 } from './migrations/1740000013300-automation-waiting-executions.js';
import { AutomationFormsDataTables1740000013400 } from './migrations/1740000013400-automation-forms-data-tables.js';
import { AutomationEventSubscriptions1740000013500 } from './migrations/1740000013500-automation-event-subscriptions.js';
import { AutomationPhase1VersioningFoldersTags1740000013600 } from './migrations/1740000013600-automation-phase1-versioning-folders-tags.js';
import { PeoplePoliciesLearning1740000013700 } from './migrations/1740000013700-people-policies-learning.js';
import { RecruitingPlatform1740000013800 } from './migrations/1740000013800-recruiting-platform.js';
import { RecruitingCandidateTokens1740000013900 } from './migrations/1740000013900-recruiting-candidate-tokens.js';
import { RecruitingRoomSettings1740000019000 } from './migrations/1740000019000-recruiting-room-settings.js';
import { UserPins1740000019100 } from './migrations/1740000019100-user-pins.js';
import { RecruitingReliability1740000019200 } from './migrations/1740000019200-recruiting-reliability.js';
import { RecruitingWebhooks1740000019300 } from './migrations/1740000019300-recruiting-webhooks.js';
import { RecruitingPrivacy1740000019400 } from './migrations/1740000019400-recruiting-privacy.js';
import { PlatformIdempotency1740000019500 } from './migrations/1740000019500-platform-idempotency.js';
import { RecruitingWithdrawnBy1740000019600 } from './migrations/1740000019600-recruiting-withdrawn-by.js';
import { SupplyLookupIndexes1740000019700 } from './migrations/1740000019700-supply-lookup-indexes.js';
import { SupplySearchTrigram1740000019800 } from './migrations/1740000019800-supply-search-trigram.js';
import { FinanceLedger1740000020000 } from './migrations/1740000020000-finance-ledger.js';
import { SupplyPlanningSourcingLogistics1740000020100 } from './migrations/1740000020100-supply-planning-sourcing-logistics.js';
import { CrmSalesHub1740000020200 } from './migrations/1740000020200-crm-sales-hub.js';
import { Manufacturing1740000020400 } from './migrations/1740000020400-manufacturing.js';
import { CrmSalesInsights1740000020500 } from './migrations/1740000020500-crm-sales-insights.js';
import { Sales1740000020600 } from './migrations/1740000020600-sales.js';
import { ManufacturingOpsInventoryControl1740000020800 } from './migrations/1740000020800-manufacturing-ops-inventory-control.js';
import { FinanceCloseBanking1740000021200 } from './migrations/1740000021200-finance-close-banking.js';
import { FinanceGlobal1740000021300 } from './migrations/1740000021300-finance-global.js';
import { PeopleLifecycleLinks1740000021100 } from './migrations/1740000021100-people-lifecycle-links.js';
import { Payables1740000021000 } from './migrations/1740000021000-payables.js';
import { SupplierQuality1740000021550 } from './migrations/1740000021550-supplier-quality.js';
import { Service1740000021600 } from './migrations/1740000021600-service.js';
import { SalesCreditPricingReturns1740000021700 } from './migrations/1740000021700-sales-credit-pricing-returns.js';
import { Insights1740000021800 } from './migrations/1740000021800-insights.js';
import { ProjectAccounting1740000021900 } from './migrations/1740000021900-project-accounting.js';
import { ServiceEscalationTime1740000022000 } from './migrations/1740000022000-service-escalation-time.js';
import { DealDeskRecurringCommissions1740000022100 } from './migrations/1740000022100-deal-desk-recurring-commissions.js';
import { PeopleHrSuite1740000022500 } from './migrations/1740000022500-people-hr-suite.js';
import { FinancePlanning1740000022600 } from './migrations/1740000022600-finance-planning.js';
import { AutomationPlatform1740000022700 } from './migrations/1740000022700-automation-platform.js';
import { AutomationCronSchedules1740000022900 } from './migrations/1740000022900-automation-cron-schedules.js';
import { SalesOrderManagement1740000022800 } from './migrations/1740000022800-sales-order-management.js';
import { SalesOutbound1740000023000 } from './migrations/1740000023000-sales-outbound.js';
import { RecruitingHiringOps1740000023150 } from './migrations/1740000023150-recruiting-hiring-ops.js';
import { WarehouseTasks1740000023200 } from './migrations/1740000023200-warehouse-tasks.js';
import { CrossDocking1740000023300 } from './migrations/1740000023300-cross-docking.js';
import { AuthMfaSso1740000024000 } from './migrations/1740000024000-auth-mfa-sso.js';
import { SsoSecrets1740000024100 } from './migrations/1740000024100-sso-secrets.js';
import { RevenueRecognition1740000024200 } from './migrations/1740000024200-revenue-recognition.js';
import { MultiOrganizationDev1740000024300 } from './migrations/1740000024300-multi-organization-dev.js';
import { PaymentLinks1740000024400 } from './migrations/1740000024400-payment-links.js';
import { CustomerPortal1740000024500 } from './migrations/1740000024500-customer-portal.js';
import { FieldService1740000024600 } from './migrations/1740000024600-field-service.js';
import { Appointments1740000024700 } from './migrations/1740000024700-appointments.js';
import { SuiteExpansion1740000024800 } from './migrations/1740000024800-suite-expansion.js';
import { SaasBilling1740000024900 } from './migrations/1740000024900-saas-billing.js';
import { SuiteWave31740000025000 } from './migrations/1740000025000-suite-wave3.js';
import { SuiteWave41740000025100 } from './migrations/1740000025100-suite-wave4.js';
import { PlatformLogs1740000025200 } from './migrations/1740000025200-platform-logs.js';
import { DropRetiredSuiteModules1740000025300 } from './migrations/1740000025300-drop-retired-suite-modules.js';
import { WorkCapabilities1740000025400 } from './migrations/1740000025400-work-capabilities.js';
import { WorkPlanning1740000025500 } from './migrations/1740000025500-work-planning.js';
import { SalesDesk1740000025600 } from './migrations/1740000025600-sales-desk.js';
import { WorkFlow1740000025600 } from './migrations/1740000025600-work-flow.js';
import { FinanceControl1740000025700 } from './migrations/1740000025700-finance-control.js';
import { AutomationOps1740000025700 } from './migrations/1740000025700-automation-ops.js';
import { WorkPmo1740000025800 } from './migrations/1740000025800-work-pmo.js';
import { WorkPmoControl1740000025900 } from './migrations/1740000025900-work-pmo-control.js';
import { SalesCommercial1740000026200 } from './migrations/1740000026200-sales-commercial.js';
import { FinanceAdvanced1740000026300 } from './migrations/1740000026300-finance-advanced.js';
import { WorkPmoOperate1740000026000 } from './migrations/1740000026000-work-pmo-operate.js';
import { WorkPmoDelivery1740000026400 } from './migrations/1740000026400-work-pmo-delivery.js';
import { EmailCampaignsJourneys1740000026500 } from './migrations/1740000026500-email-campaigns-journeys.js';
import { ServiceChannels1740000026600 } from './migrations/1740000026600-service-channels.js';
import { CrmAssistant1740000026700 } from './migrations/1740000026700-crm-assistant.js';
import { PosStoreDesk1740000026800 } from './migrations/1740000026800-pos-store-desk.js';
import { CommerceUnify1740000026900 } from './migrations/1740000026900-commerce-unify.js';
import { StatutoryPayroll1740000027000 } from './migrations/1740000027000-statutory-payroll.js';
import { TaxEngine1740000027100 } from './migrations/1740000027100-tax-engine.js';
import { CustomerAccountPortal1740000027200 } from './migrations/1740000027200-customer-account-portal.js';
import { FieldServiceRebuild1740000027300 } from './migrations/1740000027300-field-service-rebuild.js';
import { BankFeedsOcr1740000027400 } from './migrations/1740000027400-bank-feeds-ocr.js';
import { GrowthModules1740000027500 } from './migrations/1740000027500-growth-modules.js';
import { SuiteChannels1740000027600 } from './migrations/1740000027600-suite-channels.js';
import { SuitePlatform1740000027700 } from './migrations/1740000027700-suite-platform.js';
import { SuiteGrowth1740000027800 } from './migrations/1740000027800-suite-growth.js';
import { SuiteOffice1740000027900 } from './migrations/1740000027900-suite-office.js';
import { OfficeShare1740000028000 } from './migrations/1740000028000-office-share.js';
import { SuiteReach1740000028100 } from './migrations/1740000028100-suite-reach.js';
import { SuiteStudio1740000028200 } from './migrations/1740000028200-suite-studio.js';
import { SuiteRetain1740000028300 } from './migrations/1740000028300-suite-retain.js';
import { SuiteOperate1740000028400 } from './migrations/1740000028400-suite-operate.js';
import { SuiteSettle1740000028500 } from './migrations/1740000028500-suite-settle.js';
import { SuiteAdvance1740000028600 } from './migrations/1740000028600-suite-advance.js';
import { SuiteUnify1740000028700 } from './migrations/1740000028700-suite-unify.js';
import { SuiteExtend1740000028800 } from './migrations/1740000028800-suite-extend.js';
import { SuiteScale1740000028900 } from './migrations/1740000028900-suite-scale.js';
import { SuitePulse1740000029000 } from './migrations/1740000029000-suite-pulse.js';
import { SuiteRelay1740000029100 } from './migrations/1740000029100-suite-relay.js';
import { SuiteHarbor1740000029200 } from './migrations/1740000029200-suite-harbor.js';
import { SuiteBeacon1740000029300 } from './migrations/1740000029300-suite-beacon.js';
import { SuiteRidge1740000029400 } from './migrations/1740000029400-suite-ridge.js';
import { SuiteVale1740000029500 } from './migrations/1740000029500-suite-vale.js';
import { SuiteMoor1740000029600 } from './migrations/1740000029600-suite-moor.js';
import { SuiteCove1740000029700 } from './migrations/1740000029700-suite-cove.js';
import { SuiteDune1740000029800 } from './migrations/1740000029800-suite-dune.js';
import { SuiteCrest1740000029900 } from './migrations/1740000029900-suite-crest.js';
import { SuiteFjord1740000030000 } from './migrations/1740000030000-suite-fjord.js';
import { SuiteGlacier1740000030100 } from './migrations/1740000030100-suite-glacier.js';
import { SuiteMarsh1740000030200 } from './migrations/1740000030200-suite-marsh.js';
import { SuiteDelta1740000030300 } from './migrations/1740000030300-suite-delta.js';
import { SuiteMesa1740000030400 } from './migrations/1740000030400-suite-mesa.js';
import { SuiteCanyon1740000030500 } from './migrations/1740000030500-suite-canyon.js';
import { SuiteBluff1740000030600 } from './migrations/1740000030600-suite-bluff.js';
import { SuiteCliff1740000030700 } from './migrations/1740000030700-suite-cliff.js';
import { SuiteShoal1740000030800 } from './migrations/1740000030800-suite-shoal.js';
import { AutomationScale1740000026100 } from './migrations/1740000026100-automation-scale.js';
import { RecruitingCalendarSync1740000019700 } from './migrations/1740000019700-recruiting-calendar-sync.js';
import { RecruitingMessaging1740000019910 } from './migrations/1740000019910-recruiting-messaging.js';
import { RecruitingRoomFiles1740000019920 } from './migrations/1740000019920-recruiting-room-files.js';
import { PlatformSeedRuns1740000019930 } from './migrations/1740000019930-platform-seed-runs.js';
import { RecruitingAnalyticsIndexes1740000019935 } from './migrations/1740000019935-recruiting-analytics-indexes.js';
import { RecruitingProctoring1740000019940 } from './migrations/1740000019940-recruiting-proctoring.js';
import { RecruitingProctoringPlus1740000019950 } from './migrations/1740000019950-recruiting-proctoring-plus.js';
import { RecruitingPrograms1740000019960 } from './migrations/1740000019960-recruiting-programs.js';
import { WorkspaceProducts1740000013100 } from './migrations/1740000013100-workspace-products.js';
import { AutomationTriggers1740000013000 } from './migrations/1740000013000-automation-triggers.js';
import { CoreApprovalsSupplyFoundation1740000013900 } from './migrations/1740000013900-core-approvals-supply-foundation.js';
import { SupplyInventory1740000014000 } from './migrations/1740000014000-supply-inventory.js';
import { SupplyProcurement1740000014100 } from './migrations/1740000014100-supply-procurement.js';
import { SupplyAssets1740000014200 } from './migrations/1740000014200-supply-assets.js';
import { SupplyFinance1740000014300 } from './migrations/1740000014300-supply-finance.js';

export function createDataSource(url: string): DataSource {
  return new DataSource({
    type: 'postgres',
    url,
    entities: [...PERSISTENCE_ENTITIES],
    migrations: [
      InitCore1740000000000,
      Organization1740000001000,
      UserLastWorkspace1740000002000,
      RolesInvitesPlatform1740000003000,
      PlatformRoles1740000004000,
      PlatformOutbox1740000005000,
      Projects1740000006000,
      Options1740000007000,
      Tasks1740000008000,
      Docs1740000009000,
      DocEditor1740000009100,
      WorkspaceSettings1740000009200,
      Teams1740000009300,
      PeopleCore1740000010000,
      PeopleLeave1740000010100,
      PeopleTime1740000010200,
      PeopleWorkflows1740000010300,
      PeopleExtended1740000010400,
      EmployeeProvisioning1740000010500,
      Sprints1740000010600,
      OptionLifecycle1740000010700,
      ManpowerPlanning1740000010800,
      WorkspaceSettingsProfile1740000010900,
      WorkspaceSettingsOps1740000011000,
      TaskCustomFields1740000011100,
      WorkCalendar1740000011200,
      CrmCore1740000011300,
      CrmContactsExtended1740000011400,
      CrmFoundationPhase11740000011500,
      CrmCompanyDescription1740000011600,
      WorkWhiteboards1740000011700,
      WorkWhiteboardFolders1740000011800,
      NexusWhiteboards1740000011900,
      WhiteboardKinds1740000012000,
      WorkspaceChat1740000012100,
      WorkspaceStorageFiles1740000012200,
      WorkspaceChatTeams1740000012300,
      TaskCommentsAttachments1740000012400,
      CrmJourneyExtensions1740000012500,
      CrmSuccessInvoices1740000012600,
      CrmCampaigns1740000012700,
      CrmAssignmentRules1740000012800,
      AutomationsCore1740000012900,
      AutomationTriggers1740000013000,
      WorkspaceProducts1740000013100,
      AutomationUsageLimits1740000013200,
      AutomationWaitingExecutions1740000013300,
      AutomationFormsDataTables1740000013400,
      AutomationEventSubscriptions1740000013500,
      AutomationPhase1VersioningFoldersTags1740000013600,
      PeoplePoliciesLearning1740000013700,
      RecruitingPlatform1740000013800,
      RecruitingCandidateTokens1740000013900,
      RecruitingRoomSettings1740000019000,
      UserPins1740000019100,
      RecruitingReliability1740000019200,
      RecruitingWebhooks1740000019300,
      RecruitingPrivacy1740000019400,
      PlatformIdempotency1740000019500,
      RecruitingWithdrawnBy1740000019600,
      RecruitingCalendarSync1740000019700,
      RecruitingMessaging1740000019910,
      RecruitingRoomFiles1740000019920,
      PlatformSeedRuns1740000019930,
      RecruitingAnalyticsIndexes1740000019935,
      RecruitingProctoring1740000019940,
      RecruitingProctoringPlus1740000019950,
      RecruitingPrograms1740000019960,
      CoreApprovalsSupplyFoundation1740000013900,
      SupplyInventory1740000014000,
      SupplyProcurement1740000014100,
      SupplyAssets1740000014200,
      SupplyFinance1740000014300,
      SupplyLookupIndexes1740000019700,
      SupplySearchTrigram1740000019800,
      FinanceLedger1740000020000,
      SupplyPlanningSourcingLogistics1740000020100,
      CrmSalesHub1740000020200,
      Manufacturing1740000020400,
      CrmSalesInsights1740000020500,
      Sales1740000020600,
      ManufacturingOpsInventoryControl1740000020800,
      Payables1740000021000,
      PeopleLifecycleLinks1740000021100,
      FinanceCloseBanking1740000021200,
      FinanceGlobal1740000021300,
      SupplierQuality1740000021550,
      Service1740000021600,
      SalesCreditPricingReturns1740000021700,
      Insights1740000021800,
      ProjectAccounting1740000021900,
      ServiceEscalationTime1740000022000,
      DealDeskRecurringCommissions1740000022100,
      PeopleHrSuite1740000022500,
      FinancePlanning1740000022600,
      AutomationPlatform1740000022700,
      SalesOrderManagement1740000022800,
      AutomationCronSchedules1740000022900,
      SalesOutbound1740000023000,
      RecruitingHiringOps1740000023150,
      WarehouseTasks1740000023200,
      CrossDocking1740000023300,
      AuthMfaSso1740000024000,
      SsoSecrets1740000024100,
      RevenueRecognition1740000024200,
      MultiOrganizationDev1740000024300,
      PaymentLinks1740000024400,
      CustomerPortal1740000024500,
      FieldService1740000024600,
      Appointments1740000024700,
      SuiteExpansion1740000024800,
      SaasBilling1740000024900,
      SuiteWave31740000025000,
      SuiteWave41740000025100,
      PlatformLogs1740000025200,
      DropRetiredSuiteModules1740000025300,
      WorkCapabilities1740000025400,
      WorkPlanning1740000025500,
      SalesDesk1740000025600,
      WorkFlow1740000025600,
      FinanceControl1740000025700,
      AutomationOps1740000025700,
      WorkPmo1740000025800,
      WorkPmoControl1740000025900,
      WorkPmoOperate1740000026000,
      AutomationScale1740000026100,
      SalesCommercial1740000026200,
      FinanceAdvanced1740000026300,
      WorkPmoDelivery1740000026400,
      EmailCampaignsJourneys1740000026500,
      ServiceChannels1740000026600,
      CrmAssistant1740000026700,
      PosStoreDesk1740000026800,
      CommerceUnify1740000026900,
      StatutoryPayroll1740000027000,
      TaxEngine1740000027100,
      CustomerAccountPortal1740000027200,
      FieldServiceRebuild1740000027300,
      BankFeedsOcr1740000027400,
      GrowthModules1740000027500,
      SuiteChannels1740000027600,
      SuitePlatform1740000027700,
      SuiteGrowth1740000027800,
      SuiteOffice1740000027900,
      OfficeShare1740000028000,
      SuiteReach1740000028100,
      SuiteStudio1740000028200,
      SuiteRetain1740000028300,
      SuiteOperate1740000028400,
      SuiteSettle1740000028500,
      SuiteAdvance1740000028600,
      SuiteUnify1740000028700,
      SuiteExtend1740000028800,
      SuiteScale1740000028900,
      SuitePulse1740000029000,
      SuiteRelay1740000029100,
      SuiteHarbor1740000029200,
      SuiteBeacon1740000029300,
      SuiteRidge1740000029400,
      SuiteVale1740000029500,
      SuiteMoor1740000029600,
      SuiteCove1740000029700,
      SuiteDune1740000029800,
      SuiteCrest1740000029900,
      SuiteFjord1740000030000,
      SuiteGlacier1740000030100,
      SuiteMarsh1740000030200,
      SuiteDelta1740000030300,
      SuiteMesa1740000030400,
      SuiteCanyon1740000030500,
      SuiteBluff1740000030600,
      SuiteCliff1740000030700,
      SuiteShoal1740000030800,
      // PEOPLE-MIGRATIONS (append new People migrations above this line, in timestamp order)
    ],
    migrationsTableName: 'typeorm_migrations',
    synchronize: false,
    logging: false,
  });
}

export function createRuntimeDataSource(config: AppConfig): DataSource {
  return createDataSource(config.databaseUrl);
}

export function createMigrateDataSource(config: AppConfig): DataSource {
  return createDataSource(config.migrateDatabaseUrl);
}
