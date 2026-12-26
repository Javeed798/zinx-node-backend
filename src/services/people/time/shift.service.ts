import type {
  AssignShiftBody,
  CreateShiftBody,
  RosterQuery,
  RotateBody,
  UnassignShiftBody,
  UpdateShiftBody,
} from '../../../dtos/people/time/shift.schema.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { DomainError } from '../../../errors/domain-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { AttendanceSettingsRepository } from '../../../repositories/people/time/attendance-settings.repository.js';
import { ShiftRepository, type AssignmentRow, type ShiftRow } from '../../../repositories/people/time/shift.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleNotifier } from '../people-notifier.js';
import type { PeopleScope } from '../people-access.js';
import { addDays, daysBetween, eachDate, hhmmToMinutes } from './time-clock.js';
import { SHIFTS_SLUG, type TimeAccess } from './time-access.js';

const MAX_ROSTER_DAYS = 42;

/** Shift definitions, default/dated assignments, rotation and the roster calendar. */
export class ShiftService {
  private readonly shifts = new ShiftRepository();
  private readonly settings = new AttendanceSettingsRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
    private readonly notifier: PeopleNotifier,
  ) {}

  /** Employee exit: rota after the last working day is removed, and open swap requests dropped. */
  async endForExit(tx: SqlExecutor, workspaceId: string, employeeId: string, lastDay: string): Promise<number> {
    const trimmed = await tx.query(
      `UPDATE peo_shift_assignments SET end_date = $3::date
        WHERE workspace_id = $1 AND employee_id = $2 AND start_date <= $3::date AND end_date > $3::date
        RETURNING id`,
      [workspaceId, employeeId, lastDay],
    );
    const removed = await tx.query(
      `DELETE FROM peo_shift_assignments WHERE workspace_id = $1 AND employee_id = $2 AND start_date > $3::date RETURNING id`,
      [workspaceId, employeeId, lastDay],
    );
    await tx.query(
      `UPDATE peo_shift_swaps SET status = 'cancelled', updated_at = now()
        WHERE workspace_id = $1 AND status = 'pending' AND requester_id = $2`,
      [workspaceId, employeeId],
    );
    return trimmed.length + removed.length;
  }

  async list(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      const settings = await this.settings.get(tx, workspaceId);
      return {
        items: await this.shifts.list(tx, workspaceId),
        defaults: {
          startTime: settings.defaultShiftStart,
          endTime: settings.defaultShiftEnd,
          workingDays: settings.workingDays,
          timezone: settings.timezone,
        },
      };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      const shift = await this.shifts.find(tx, workspaceId, id);
      if (shift === null) throw new NotFoundError('Shift', id);
      // The member list is HR's; everyone else only sees the head count.
      const members = scope.isHr ? await this.shifts.members(tx, id) : [];
      return { shift, members };
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateShiftBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      this.access.access.requireHr(scope);
      this.assertTimes(body.startTime, body.endTime);
      if (await this.shifts.nameTaken(tx, workspaceId, body.name)) {
        throw new ConflictError('SHIFT_NAME_TAKEN', 'A shift with this name already exists');
      }
      const id = await this.shifts.insert(tx, workspaceId, actor.userId, {
        ...body,
        isNightShift: body.isNightShift ?? hhmmToMinutes(body.endTime) <= hhmmToMinutes(body.startTime),
      });
      return { shift: await this.shifts.find(tx, workspaceId, id) };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateShiftBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      this.access.access.requireHr(scope);
      const current = await this.shifts.find(tx, workspaceId, id);
      if (current === null) throw new NotFoundError('Shift', id);
      this.assertTimes(body.startTime ?? current.startTime, body.endTime ?? current.endTime);
      if (body.name !== undefined && (await this.shifts.nameTaken(tx, workspaceId, body.name, id))) {
        throw new ConflictError('SHIFT_NAME_TAKEN', 'A shift with this name already exists');
      }
      await this.shifts.update(tx, id, body);
      return { shift: await this.shifts.find(tx, workspaceId, id) };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      this.access.access.requireHr(scope);
      if ((await this.shifts.find(tx, workspaceId, id)) === null) throw new NotFoundError('Shift', id);
      await this.shifts.remove(tx, id);
    });
  }

  private assertTimes(start: string, end: string): void {
    if (start === end) throw new DomainError('SHIFT_ZERO_LENGTH', 'A shift cannot start and end at the same time');
  }

  private async requireEmployees(tx: SqlExecutor, scope: PeopleScope, ids: readonly string[]) {
    const unique = [...new Set(ids)];
    const found = await this.access.employees.findMany(tx, scope.workspaceId, unique);
    if (found.length !== unique.length) {
      throw new DomainError('EMPLOYEE_NOT_FOUND', 'One or more employees do not exist in this workspace');
    }
    return found;
  }

  async assign(actor: Actor, workspaceId: string, id: string, body: AssignShiftBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      this.access.access.requireHr(scope);
      const shift = await this.shifts.find(tx, workspaceId, id);
      if (shift === null) throw new NotFoundError('Shift', id);
      const employees = await this.requireEmployees(tx, scope, body.employeeIds);

      if (body.startDate === undefined) {
        await this.shifts.setDefaultShift(tx, workspaceId, employees.map((e) => e.id), id);
      } else {
        const endDate = body.endDate ?? body.startDate;
        if (daysBetween(body.startDate, endDate) > 366) {
          throw new DomainError('ASSIGNMENT_TOO_LONG', 'A dated assignment can span at most a year');
        }
        const ids = employees.map((e) => e.id);
        await this.shifts.clearAssignments(tx, ids, body.startDate, endDate, 'manual');
        for (const employeeId of ids) {
          await this.shifts.insertAssignment(tx, {
            workspaceId,
            employeeId,
            shiftId: id,
            startDate: body.startDate,
            endDate,
            source: 'manual',
            createdBy: actor.userId,
          });
        }
      }

      const label = body.startDate ? `from ${body.startDate}${body.endDate ? ` to ${body.endDate}` : ''}` : 'as your default shift';
      await this.notifier.notifyMany(
        tx,
        employees.flatMap((employee) => (employee.userId ? [employee.userId] : [])),
        {
          workspaceId,
          kind: 'shift.assigned',
          title: 'Shift assigned',
          body: `You were assigned to ${shift.name} (${shift.startTime}–${shift.endTime}) ${label}.`,
          actionUrl: this.access.url(scope, 'shifts'),
          actorId: actor.userId,
        },
      );
      return { shift: await this.shifts.find(tx, workspaceId, id), assigned: employees.length };
    });
  }

  async unassign(actor: Actor, workspaceId: string, id: string, body: UnassignShiftBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      this.access.access.requireHr(scope);
      if ((await this.shifts.find(tx, workspaceId, id)) === null) throw new NotFoundError('Shift', id);
      const members = new Set((await this.shifts.members(tx, id)).map((member) => member.id));
      const targets = body.employeeIds.filter((employeeId) => members.has(employeeId));
      if (targets.length > 0) await this.shifts.setDefaultShift(tx, workspaceId, targets, null);
      return { shift: await this.shifts.find(tx, workspaceId, id), unassigned: targets.length };
    });
  }

  /**
   * Cycles people through an ordered list of shifts: person `i` starts on shift `i` and moves
   * to the next every `rotationDays`. Re-running replaces earlier rotation blocks in the range.
   */
  async rotate(actor: Actor, workspaceId: string, body: RotateBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      this.access.access.requireHr(scope);
      const shiftIds = [...body.shiftIds];
      const shiftRows = await this.shifts.findMany(tx, workspaceId, [...new Set(shiftIds)]);
      if (shiftRows.length !== new Set(shiftIds).size) throw new NotFoundError('Shift');
      const employees = await this.requireEmployees(tx, scope, body.employeeIds);
      const ids = employees.map((employee) => employee.id);

      const endDate = addDays(body.startDate, body.rotationDays * body.cycles - 1);
      await this.shifts.clearAssignments(tx, ids, body.startDate, endDate, 'rotation');

      const names = new Map(shiftRows.map((row) => [row.id, row.name]));
      const schedule: { employeeId: string; blocks: { shiftId: string; shiftName: string; startDate: string; endDate: string }[] }[] = [];
      employees.forEach((employee, index) => {
        schedule.push({ employeeId: employee.id, blocks: [] });
        for (let cycle = 0; cycle < body.cycles; cycle += 1) {
          const shiftId = shiftIds[(index + cycle) % shiftIds.length]!;
          const startDate = addDays(body.startDate, cycle * body.rotationDays);
          schedule[index]!.blocks.push({
            shiftId,
            shiftName: names.get(shiftId) ?? '',
            startDate,
            endDate: addDays(startDate, body.rotationDays - 1),
          });
        }
      });
      for (const person of schedule) {
        for (const block of person.blocks) {
          await this.shifts.insertAssignment(tx, {
            workspaceId,
            employeeId: person.employeeId,
            shiftId: block.shiftId,
            startDate: block.startDate,
            endDate: block.endDate,
            source: 'rotation',
            createdBy: actor.userId,
          });
        }
      }
      return { rotationDays: body.rotationDays, cycles: body.cycles, from: body.startDate, to: endDate, schedule };
    });
  }

  /** Who works which shift on each day. HR sees everyone, managers their team, others themselves. */
  async roster(actor: Actor, workspaceId: string, query: RosterQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      if (query.to < query.from) throw new DomainError('RANGE_INVALID', 'The end date is before the start date');
      if (daysBetween(query.from, query.to) + 1 > MAX_ROSTER_DAYS) {
        throw new DomainError('RANGE_TOO_LARGE', `A roster covers at most ${MAX_ROSTER_DAYS} days`);
      }
      const ids = await this.access.visibleIds(tx, scope);
      const [employees, shifts, assignments, holidays, settings] = await Promise.all([
        this.access.employees.listActive(tx, workspaceId, ids, query.departmentId ?? null),
        this.shifts.list(tx, workspaceId),
        this.shifts.assignmentsBetween(tx, workspaceId, ids, query.from, query.to),
        this.access.employees.holidays(tx, workspaceId, query.from, query.to),
        this.settings.get(tx, workspaceId),
      ]);
      const dates = eachDate(query.from, query.to);
      const byEmployee = new Map<string, AssignmentRow[]>();
      for (const assignment of assignments) {
        const list = byEmployee.get(assignment.employeeId) ?? [];
        list.push(assignment);
        byEmployee.set(assignment.employeeId, list);
      }
      const rank = (a: AssignmentRow) => (a.source === 'swap' ? 2 : 1);

      return {
        from: query.from,
        to: query.to,
        dates,
        workingDays: settings.workingDays,
        shifts,
        holidays,
        employees: employees.map((employee) => {
          const own = byEmployee.get(employee.id) ?? [];
          const days: Record<string, { shiftId: string | null; source: 'swap' | 'rotation' | 'manual' | 'default' }> = {};
          for (const date of dates) {
            const covering = own
              .filter((a) => a.startDate <= date && a.endDate >= date)
              .sort((a, b) => rank(b) - rank(a) || b.createdAt.getTime() - a.createdAt.getTime())[0];
            days[date] = covering
              ? { shiftId: covering.shiftId, source: covering.source as 'swap' | 'rotation' | 'manual' }
              : { shiftId: employee.shiftId, source: 'default' };
          }
          return {
            id: employee.id,
            name: employee.name,
            departmentName: employee.departmentName,
            defaultShiftId: employee.shiftId,
            days,
          };
        }),
      };
    });
  }
}

export type { ShiftRow };
