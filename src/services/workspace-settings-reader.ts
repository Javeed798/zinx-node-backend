import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { mergeSettingsProfile, type SettingsProfile } from './workspace-settings.types.js';

export class WorkspaceSettingsReader {
  constructor(private readonly sql: UnitOfWork) {}

  async profileForWorkspace(workspaceId: string): Promise<SettingsProfile> {
    const rows = await this.sql.read((tx) =>
      tx.query<{ settingsProfile: unknown }>(
        `SELECT settings_profile AS "settingsProfile"
           FROM core_workspaces
          WHERE id = $1 AND deleted_at IS NULL`,
        [workspaceId],
      ),
    );
    return mergeSettingsProfile(rows[0]?.settingsProfile ?? null);
  }

  /** Uses the default workspace, else the oldest active workspace in the org. */
  async profileForOrganization(organizationId: string): Promise<SettingsProfile> {
    const rows = await this.sql.read((tx) =>
      tx.query<{ settingsProfile: unknown }>(
        `SELECT w.settings_profile AS "settingsProfile"
           FROM core_workspaces w
          WHERE w.organization_id = $1
            AND w.deleted_at IS NULL
          ORDER BY w.is_default DESC, w.created_at ASC
          LIMIT 1`,
        [organizationId],
      ),
    );
    return mergeSettingsProfile(rows[0]?.settingsProfile ?? null);
  }

  async profileForUser(user: {
    organizationId: string | null;
    lastWorkspaceId: string | null;
  }): Promise<SettingsProfile | null> {
    if (user.lastWorkspaceId !== null) {
      return this.profileForWorkspace(user.lastWorkspaceId);
    }
    if (user.organizationId !== null) {
      return this.profileForOrganization(user.organizationId);
    }
    return null;
  }
}
