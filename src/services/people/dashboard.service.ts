import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { DashboardRepository } from '../../repositories/people/dashboard.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess } from './people-access.js';

export const DASHBOARD_SLUG = 'people.dashboard';

/**
 * Company-wide numbers (headcount, attrition, mix) are HR-only; everyone else
 * gets the friendly half: upcoming holidays, announcements, new faces.
 */
export class DashboardService {
  private readonly repo = new DashboardRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, DASHBOARD_SLUG);
      const department = await this.repo.viewerDepartment(tx, workspaceId, actor.userId);
      // Sequential on purpose: a transaction owns a single connection.
      const holidays = await this.repo.upcomingHolidays(tx, workspaceId);
      const announcements = await this.repo.recentAnnouncements(tx, workspaceId, department);
      const joiners = await this.repo.newJoiners(tx, workspaceId);
      const anniversaries = await this.repo.anniversaries(tx, workspaceId);

      const social = { holidays, announcements, newJoiners: joiners, anniversaries };
      if (!scope.isHr) return { isHr: false as const, ...social };

      const headcount = await this.repo.headcount(tx, workspaceId);
      const departments = await this.repo.byDepartment(tx, workspaceId);
      const employmentTypes = await this.repo.byEmploymentType(tx, workspaceId);
      const movement = await this.repo.joinersByMonth(tx, workspaceId);
      return { isHr: true as const, ...social, headcount, departments, employmentTypes, movement };
    });
  }
}
