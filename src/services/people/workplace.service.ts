import { randomUUID } from 'node:crypto';

import type {
  CreateHolidayBody,
  CreateLocationBody,
  UpdateHolidayBody,
  UpdateLocationBody,
} from '../../dtos/people/workplace.schema.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { WorkplaceRepository } from '../../repositories/people/workplace.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess } from './people-access.js';

export const LOCATIONS_SLUG = 'people.locations';
export const HOLIDAYS_SLUG = 'people.holidays';

/** Office locations (geofence anchors) and the company holiday calendar. */
export class WorkplaceService {
  private readonly repo = new WorkplaceRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
  ) {}

  // ---- locations ----------------------------------------------------------
  async listLocations(actor: Actor, workspaceId: string, includeInactive: boolean) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LOCATIONS_SLUG);
      return { items: await this.repo.listLocations(tx, workspaceId, includeInactive && scope.isHr) };
    });
  }

  async createLocation(actor: Actor, workspaceId: string, input: CreateLocationBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LOCATIONS_SLUG);
      this.access.requireLevel(scope, AccessLevel.WRITE, 'You cannot add locations');
      if (await this.repo.locationNameTaken(tx, workspaceId, input.name)) {
        throw new ConflictError('LOCATION_EXISTS', 'A location with that name already exists');
      }
      await this.repo.insertLocation(tx, id, workspaceId, actor.userId, input);
    });
    return this.getLocation(actor, workspaceId, id);
  }

  async updateLocation(actor: Actor, workspaceId: string, id: string, input: UpdateLocationBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LOCATIONS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'You cannot edit locations');
      if ((await this.repo.findLocation(tx, workspaceId, id)) === null) throw new NotFoundError('Location', id);
      if (input.name && (await this.repo.locationNameTaken(tx, workspaceId, input.name, id))) {
        throw new ConflictError('LOCATION_EXISTS', 'A location with that name already exists');
      }
      await this.repo.updateLocation(tx, workspaceId, id, input);
    });
    return this.getLocation(actor, workspaceId, id);
  }

  async deleteLocation(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LOCATIONS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'You cannot remove locations');
      if ((await this.repo.findLocation(tx, workspaceId, id)) === null) throw new NotFoundError('Location', id);
      const [use] = await tx.query<{ transfers: number }>(
        `SELECT count(*)::int AS transfers FROM peo_transfers
          WHERE workspace_id = $1 AND to_location_id = $2 AND status IN ('draft', 'pending', 'approved') AND deleted_at IS NULL`,
        [workspaceId, id],
      );
      if (use && use.transfers > 0) {
        throw new ConflictError(
          'LOCATION_IN_USE',
          `${use.transfers} open transfer${use.transfers === 1 ? '' : 's'} move people to this location. Complete or cancel them first.`,
        );
      }
      await this.repo.deleteLocation(tx, workspaceId, id);
    });
  }

  private async getLocation(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, LOCATIONS_SLUG);
      const row = await this.repo.findLocation(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Location', id);
      return row;
    });
  }

  // ---- holidays -----------------------------------------------------------
  async listHolidays(actor: Actor, workspaceId: string, year: number) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, HOLIDAYS_SLUG);
      return { year, items: await this.repo.listHolidays(tx, workspaceId, year) };
    });
  }

  async createHoliday(actor: Actor, workspaceId: string, input: CreateHolidayBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, HOLIDAYS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'Only HR can edit the holiday calendar');
      if (await this.repo.holidayTaken(tx, workspaceId, input.date, input.name)) {
        throw new ConflictError('HOLIDAY_EXISTS', 'That holiday is already on the calendar');
      }
      await this.repo.insertHoliday(tx, id, workspaceId, actor.userId, input);
    });
    return this.sql.read(async (tx) => {
      const row = await this.repo.findHoliday(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Holiday', id);
      return row;
    });
  }

  async updateHoliday(actor: Actor, workspaceId: string, id: string, input: UpdateHolidayBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, HOLIDAYS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'Only HR can edit the holiday calendar');
      const existing = await this.repo.findHoliday(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Holiday', id);
      const name = input.name ?? existing.name;
      const date = input.date ?? existing.date;
      if (await this.repo.holidayTaken(tx, workspaceId, date, name, id)) {
        throw new ConflictError('HOLIDAY_EXISTS', 'That holiday is already on the calendar');
      }
      await this.repo.updateHoliday(tx, workspaceId, id, input);
    });
    return this.sql.read(async (tx) => {
      const row = await this.repo.findHoliday(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Holiday', id);
      return row;
    });
  }

  async deleteHoliday(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, HOLIDAYS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'Only HR can edit the holiday calendar');
      if ((await this.repo.findHoliday(tx, workspaceId, id)) === null) throw new NotFoundError('Holiday', id);
      await this.repo.deleteHoliday(tx, workspaceId, id);
    });
  }
}
