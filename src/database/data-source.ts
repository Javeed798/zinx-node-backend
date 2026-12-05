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
import { WorkspaceProducts1740000013100 } from './migrations/1740000013100-workspace-products.js';
import { AutomationTriggers1740000013000 } from './migrations/1740000013000-automation-triggers.js';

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
