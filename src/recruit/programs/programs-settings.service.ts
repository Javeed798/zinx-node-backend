import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, RECRUIT_SLUGS } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import { loadPrograms, mergePrograms, type ProgramSettingsPatch, savePrograms } from './program-settings.js';
import { requireMembers } from './shared.js';

/** Workspace switches for requisitions, referrals, blind review, surveys, diversity and tracking. */
export class ProgramsSettingsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
  ) {}

  async get(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.READ);
      return { ...(await loadPrograms(tx, workspaceId)), canManage: this.access.can(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE) };
    });
  }

  async update(actor: Actor, workspaceId: string, patch: ProgramSettingsPatch) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'Only recruiting admins can change hiring programs');
      if (patch.requisitions?.approverIds?.length) await requireMembers(tx, workspaceId, patch.requisitions.approverIds, 'requisitions.approverIds');
      const before = await loadPrograms(tx, workspaceId);
      const next = mergePrograms(before, patch);
      await savePrograms(tx, workspaceId, next, actor.userId);
      // Blind review and diversity change who sees what, so their switches are audited.
      if (JSON.stringify(before.blind) !== JSON.stringify(next.blind) || JSON.stringify(before.diversity) !== JSON.stringify(next.diversity)) {
        await audit(tx, {
          workspaceId,
          actor: { type: 'user', id: actor.userId },
          entity: 'recruit_programs',
          entityId: workspaceId,
          action: 'programs_updated',
          data: { blind: next.blind, diversity: { enabled: next.diversity.enabled, minGroupSize: next.diversity.minGroupSize } },
        });
      }
      return { ...next, canManage: true };
    });
  }
}
