import type {
  BiometricCheckinBody,
  QrCheckinBody,
  StartBody,
  StopBody,
} from '../../../dtos/people/time/attendance.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import {
  AttendanceSettingsRepository,
  type AttendanceSettings,
  type DeviceRow,
} from '../../../repositories/people/time/attendance-settings.repository.js';
import {
  AttendanceRepository,
  type RecordCore,
  type SessionRow,
} from '../../../repositories/people/time/attendance.repository.js';
import type { TimeEmployee } from '../../../repositories/people/time/time-employee.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleNotifier } from '../people-notifier.js';
import type { PeopleScope } from '../people-access.js';
import { AttendanceCalculator } from './attendance-calculator.js';
import type { EmployeeService } from '../employee.service.js';
import type { AnomalyService } from './anomaly.service.js';
import { haversineMeters, localDate, secondsBetween } from './time-clock.js';
import { ATTENDANCE_SLUG, type TimeAccess } from './time-access.js';

type Geo = { latitude?: number; longitude?: number };
type ClockSource = 'web' | 'qr' | 'biometric';

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

/** Clock in / out, breaks, the live "today" status and the forgotten-clock-out sweep. */
export class AttendanceClockService {
  private readonly attendance = new AttendanceRepository();
  private readonly settingsRepo = new AttendanceSettingsRepository();
  private readonly calculator = new AttendanceCalculator();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
    private readonly anomalies: AnomalyService,
    private readonly notifier: PeopleNotifier,
    private readonly employees: EmployeeService,
  ) {}

  private async ensureEmployeeProfile(actor: Actor, workspaceId: string): Promise<void> {
    await this.employees.ensureMe(actor, workspaceId);
  }

  // --- Status ----------------------------------------------------------------------

  async status(actor: Actor, workspaceId: string) {
    await this.ensureEmployeeProfile(actor, workspaceId);
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const employeeId = this.access.access.requireSelf(scope);
      return this.buildStatus(tx, scope, employeeId);
    });
  }

  private async buildStatus(tx: SqlExecutor, scope: PeopleScope, employeeId: string) {
    const settings = await this.settingsRepo.get(tx, scope.workspaceId);
    const now = new Date();
    const workDate = localDate(now, settings.timezone);
    const record = await this.attendance.findRecordByDay(tx, employeeId, workDate);
    const sessions = record ? await this.attendance.sessionsForRecord(tx, record.id) : [];
    const active = await this.attendance.findOpenSession(tx, employeeId);
    const activeBreak = active?.breaks.find((item) => item.endedAt === null) ?? null;

    let liveWorkedSeconds = 0;
    if (active !== null) {
      const breakSeconds = active.breaks.reduce(
        (sum, item) => sum + secondsBetween(item.startedAt, item.endedAt ?? now),
        0,
      );
      liveWorkedSeconds = Math.max(0, secondsBetween(active.startedAt, now) - breakSeconds);
    }
    const expected = await this.calculator.expected(tx, employeeId, workDate, settings);

    return {
      serverTime: now,
      timezone: settings.timezone,
      workDate,
      employeeId,
      record,
      sessions,
      activeSession: active,
      activeBreak,
      onBreak: activeBreak !== null,
      liveWorkedSeconds,
      workedTodaySeconds: (record?.totalWorkedSeconds ?? 0) + (active?.endedAt === null ? liveWorkedSeconds : 0),
      expected: {
        shiftName: expected.shift?.name ?? null,
        startsAt: expected.startAt,
        endsAt: expected.endAt,
        isWorkingDay: expected.isWorkingDay,
      },
      settings: {
        geofencingEnabled: settings.geofencingEnabled,
        allowQr: settings.allowQr,
        allowBiometric: settings.allowBiometric,
      },
    };
  }

  // --- Clock in ----------------------------------------------------------------------

  async start(actor: Actor, workspaceId: string, body: StartBody) {
    return this.clockIn(actor, workspaceId, 'web', body, null);
  }

  async qrCheckin(actor: Actor, workspaceId: string, body: QrCheckinBody) {
    return this.clockIn(actor, workspaceId, 'qr', body, { kind: 'qr', code: body.token });
  }

  async biometricCheckin(actor: Actor, workspaceId: string, body: BiometricCheckinBody) {
    return this.clockIn(actor, workspaceId, 'biometric', body, { kind: 'biometric', code: body.deviceId });
  }

  private async clockIn(
    actor: Actor,
    workspaceId: string,
    source: ClockSource,
    geo: Geo & { deviceId?: string },
    device: { kind: 'qr' | 'biometric'; code: string } | null,
  ) {
    await this.ensureEmployeeProfile(actor, workspaceId);
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const employeeId = this.access.access.requireSelf(scope);
      const employee = await this.access.employeeOrThrow(tx, scope, employeeId);
      this.assertCanClock(employee);
      const settings = await this.settingsRepo.get(tx, workspaceId);

      let deviceRow: DeviceRow | null = null;
      if (device !== null) {
        if (device.kind === 'qr' && !settings.allowQr) {
          throw new DomainError('QR_DISABLED', 'QR check-in is turned off for this workspace');
        }
        if (device.kind === 'biometric' && !settings.allowBiometric) {
          throw new DomainError('BIOMETRIC_DISABLED', 'Biometric check-in is turned off for this workspace');
        }
        deviceRow = await this.settingsRepo.findDeviceByCode(tx, workspaceId, device.kind, device.code);
        if (deviceRow === null || !deviceRow.isActive) {
          throw new DomainError(
            device.kind === 'qr' ? 'QR_INVALID' : 'DEVICE_UNKNOWN',
            device.kind === 'qr' ? 'This QR code is not valid' : 'This device is not registered',
          );
        }
      }

      const location = await this.checkGeofence(tx, workspaceId, settings, geo, deviceRow?.locationId ?? null);

      if ((await this.attendance.findOpenSession(tx, employeeId)) !== null) {
        throw new ConflictError('ALREADY_CLOCKED_IN', 'You already have an active session');
      }

      const now = new Date();
      const workDate = localDate(now, settings.timezone);
      const shift = await this.attendance.effectiveShift(tx, employeeId, workDate);
      const record = await this.attendance.upsertRecord(tx, {
        workspaceId,
        employeeId,
        workDate,
        shiftId: shift?.id ?? null,
      });

      let sessionId: string;
      try {
        sessionId = await this.attendance.insertSession(tx, {
          workspaceId,
          recordId: record.id,
          employeeId,
          source,
          deviceId: deviceRow?.code ?? geo.deviceId ?? null,
          locationId: location,
          latitude: geo.latitude ?? null,
          longitude: geo.longitude ?? null,
          startedAt: now,
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictError('ALREADY_CLOCKED_IN', 'You already have an active session');
        }
        throw error;
      }
      if (deviceRow !== null) await this.settingsRepo.touchDevice(tx, deviceRow.id);

      const result = await this.calculator.recompute(tx, record, employee, settings);
      await this.settingsRepo.audit(tx, {
        workspaceId,
        employeeId,
        actorId: actor.userId,
        action: 'SESSION_START',
        metadata: { source, sessionId, latitude: geo.latitude, longitude: geo.longitude, device: deviceRow?.name },
      });

      if (result.record.lateArrivalMinutes > 0) {
        await this.anomalies.evaluateRecord(tx, result.record, employee, settings);
        await this.notifyLate(tx, scope, employee, result.record.lateArrivalMinutes);
      }

      return { session: await this.attendance.findSession(tx, workspaceId, sessionId), status: await this.buildStatus(tx, scope, employeeId) };
    });
  }

  private assertCanClock(employee: TimeEmployee): void {
    if (employee.status !== 'active' && employee.status !== 'on_leave') {
      throw new AuthorizationError('EMPLOYEE_INACTIVE', 'Your employee profile is not active');
    }
  }

  private async checkGeofence(
    tx: SqlExecutor,
    workspaceId: string,
    settings: AttendanceSettings,
    geo: Geo,
    preferredLocationId: string | null,
  ): Promise<string | null> {
    const hasPoint = geo.latitude !== undefined && geo.longitude !== undefined;
    const locations = await this.access.employees.locations(tx, workspaceId);

    if (hasPoint) {
      for (const location of locations) {
        const distance = haversineMeters(geo.latitude!, geo.longitude!, location.latitude, location.longitude);
        if (distance <= (location.radiusMeters || settings.geofenceRadiusMeters)) return location.id;
      }
    }
    if (!settings.geofencingEnabled) return preferredLocationId;

    if (!hasPoint) {
      throw new AuthorizationError('LOCATION_REQUIRED', 'Allow location access to clock in — this workspace uses geofencing');
    }
    if (settings.geofenceCenterLat !== null && settings.geofenceCenterLng !== null) {
      const distance = haversineMeters(geo.latitude!, geo.longitude!, settings.geofenceCenterLat, settings.geofenceCenterLng);
      if (distance <= settings.geofenceRadiusMeters) return preferredLocationId;
    }
    throw new AuthorizationError('OUTSIDE_GEOFENCE', 'You are outside the allowed work locations');
  }

  private async notifyLate(tx: SqlExecutor, scope: PeopleScope, employee: TimeEmployee, minutes: number): Promise<void> {
    const url = this.access.url(scope, 'attendance');
    if (employee.userId) {
      await this.notifier.notify(tx, {
        userId: employee.userId,
        workspaceId: scope.workspaceId,
        kind: 'attendance.late',
        title: 'Late arrival recorded',
        body: `You checked in ${minutes} minutes late today.`,
        actionUrl: url,
      });
    }
    if (employee.managerUserId) {
      await this.notifier.notify(tx, {
        userId: employee.managerUserId,
        workspaceId: scope.workspaceId,
        kind: 'attendance.late',
        title: 'Employee arrived late',
        body: `${employee.name} checked in ${minutes} minutes late.`,
        actionUrl: url,
        actorId: employee.userId,
      });
    }
  }

  // --- Clock out -----------------------------------------------------------------------

  async stop(actor: Actor, workspaceId: string, body: StopBody) {
    await this.ensureEmployeeProfile(actor, workspaceId);
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const employeeId = this.access.access.requireSelf(scope);
      const employee = await this.access.employeeOrThrow(tx, scope, employeeId);
      const settings = await this.settingsRepo.get(tx, workspaceId);
      const active = await this.attendance.findOpenSession(tx, employeeId);
      if (active === null) throw new ConflictError('NOT_CLOCKED_IN', 'You have no active session');

      const now = new Date();
      // A break left running is closed with the session so it can't swallow the next day.
      await this.attendance.closeOpenBreaks(tx, active.id, now);
      await this.attendance.closeSession(tx, active.id, now, {
        latitude: body.latitude ?? null,
        longitude: body.longitude ?? null,
        auto: false,
      });

      const record = await this.attendance.findRecord(tx, workspaceId, active.recordId);
      if (record === null) throw new DomainError('RECORD_MISSING', 'Attendance record is missing');
      const previousMissed = record.missedPunches;
      const result = await this.calculator.recompute(tx, record, employee, settings);
      await this.anomalies.evaluateRecord(tx, result.record, employee, settings);

      await this.notifyAfterStop(tx, scope, employee, result.record, result.overtimeAlertCreated, previousMissed, settings);
      await this.settingsRepo.audit(tx, {
        workspaceId,
        employeeId,
        actorId: actor.userId,
        action: 'SESSION_STOP',
        metadata: {
          sessionId: active.id,
          workedSeconds: result.record.totalWorkedSeconds,
          breakSeconds: result.record.breakSeconds,
        },
      });

      const durationSeconds = secondsBetween(active.startedAt, now);
      return {
        session: await this.attendance.findSession(tx, workspaceId, active.id),
        durationSeconds,
        record: result.record,
        status: await this.buildStatus(tx, scope, employeeId),
      };
    });
  }

  private async notifyAfterStop(
    tx: SqlExecutor,
    scope: PeopleScope,
    employee: TimeEmployee,
    record: RecordCore,
    overtimeCreated: boolean,
    previousMissed: number,
    settings: AttendanceSettings,
  ): Promise<void> {
    if (employee.userId === null) return;
    const url = this.access.url(scope, 'attendance');
    const base = { userId: employee.userId, workspaceId: scope.workspaceId, actionUrl: url };
    if (record.earlyDepartureMinutes > settings.earlyDepartureFlagMinutes) {
      await this.notifier.notify(tx, {
        ...base,
        kind: 'attendance.early_departure',
        title: 'Early departure recorded',
        body: `You checked out ${record.earlyDepartureMinutes} minutes early today.`,
      });
    }
    if (overtimeCreated) {
      const minutes = Math.floor(record.overtimeSeconds / 60);
      await this.notifier.notify(tx, {
        ...base,
        kind: 'attendance.overtime',
        title: 'Overtime detected',
        body: `You worked ${minutes} minutes beyond your daily threshold. You can request overtime approval.`,
        actionUrl: this.access.url(scope, 'overtime'),
      });
      await this.attendance.markAlertNotified(tx, employee.id, record.workDate);
      if (employee.managerUserId) {
        await this.notifier.notify(tx, {
          userId: employee.managerUserId,
          workspaceId: scope.workspaceId,
          kind: 'attendance.overtime',
          title: 'Overtime recorded',
          body: `${employee.name} worked ${minutes} minutes of overtime on ${record.workDate}.`,
          actionUrl: this.access.url(scope, 'overtime'),
          actorId: employee.userId,
        });
      }
    }
    if (record.missedPunches > previousMissed) {
      await this.notifier.notify(tx, {
        ...base,
        kind: 'attendance.missed_punch',
        title: 'Missed punch detected',
        body: 'Your day looks incomplete. Please request a correction.',
      });
    }
  }

  // --- Breaks ----------------------------------------------------------------------------

  async startBreak(actor: Actor, workspaceId: string, kind: string) {
    await this.ensureEmployeeProfile(actor, workspaceId);
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const employeeId = this.access.access.requireSelf(scope);
      const active = await this.attendance.findOpenSession(tx, employeeId);
      if (active === null) throw new ConflictError('NOT_CLOCKED_IN', 'Clock in before starting a break');
      if (active.breaks.some((item) => item.endedAt === null)) {
        throw new ConflictError('BREAK_ALREADY_ACTIVE', 'You are already on a break');
      }
      try {
        await this.attendance.insertBreak(tx, {
          workspaceId,
          sessionId: active.id,
          employeeId,
          kind,
          startedAt: new Date(),
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new ConflictError('BREAK_ALREADY_ACTIVE', 'You are already on a break');
        throw error;
      }
      await this.settingsRepo.audit(tx, {
        workspaceId,
        employeeId,
        actorId: actor.userId,
        action: 'BREAK_START',
        metadata: { kind },
      });
      return this.buildStatus(tx, scope, employeeId);
    });
  }

  async stopBreak(actor: Actor, workspaceId: string) {
    await this.ensureEmployeeProfile(actor, workspaceId);
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const employeeId = this.access.access.requireSelf(scope);
      const active = await this.attendance.findOpenSession(tx, employeeId);
      if (active === null) throw new ConflictError('NOT_CLOCKED_IN', 'You have no active session');
      const closed = await this.attendance.closeOpenBreaks(tx, active.id, new Date());
      if (closed === 0) throw new ConflictError('NO_ACTIVE_BREAK', 'You are not on a break');
      await this.settingsRepo.audit(tx, {
        workspaceId,
        employeeId,
        actorId: actor.userId,
        action: 'BREAK_STOP',
        metadata: { sessionId: active.id },
      });
      return this.buildStatus(tx, scope, employeeId);
    });
  }

  // --- Scheduler hook ------------------------------------------------------------------------

  /**
   * Closes sessions nobody clocked out of (older than the workspace's auto-close window).
   * The session ends at the expected shift end when that is sensible, otherwise after one
   * threshold's worth of work; it is flagged as a missed punch and the person is told to
   * file a correction. Call this from the HR scheduler (e.g. every 30 minutes).
   */
  async autoCloseOpenSessions(workspaceId?: string): Promise<{ closed: number }> {
    return this.sql.run(async (tx) => {
      const stale = await this.attendance.staleOpenSessions(tx, workspaceId ?? null);
      let closed = 0;
      for (const item of stale) {
        const employee = await this.access.employees.find(tx, item.workspaceId, item.employeeId);
        if (employee === null) continue;
        const settings = await this.settingsRepo.get(tx, item.workspaceId);
        const expected = await this.calculator.expected(tx, item.employeeId, item.workDate, settings);
        const now = new Date();
        let endAt = new Date(item.startedAt.getTime() + employee.overtimeThresholdMinutes * 60_000);
        if (expected.endAt > item.startedAt) endAt = expected.endAt;
        if (endAt > now) endAt = now;

        await this.attendance.closeOpenBreaks(tx, item.id, endAt);
        await this.attendance.closeSession(tx, item.id, endAt, { latitude: null, longitude: null, auto: true });
        const record = await this.attendance.findRecord(tx, item.workspaceId, item.recordId);
        if (record === null) continue;
        const result = await this.calculator.recompute(tx, record, employee, settings);
        await this.anomalies.evaluateRecord(tx, result.record, employee, settings);
        await this.settingsRepo.audit(tx, {
          workspaceId: item.workspaceId,
          employeeId: item.employeeId,
          actorId: null,
          action: 'SESSION_AUTO_CLOSE',
          metadata: { sessionId: item.id, endedAt: endAt.toISOString() },
        });
        if (employee.userId) {
          await this.notifier.notify(tx, {
            userId: employee.userId,
            workspaceId: item.workspaceId,
            kind: 'attendance.auto_closed',
            title: 'Your session was closed automatically',
            body: `You were still clocked in from ${item.workDate}. If the end time is wrong, request a correction.`,
            actionUrl: `/org/${await this.orgOf(tx, item.workspaceId)}/w/${item.workspaceId}/people/attendance`,
          });
        }
        closed += 1;
      }
      return { closed };
    });
  }

  private async orgOf(tx: SqlExecutor, workspaceId: string): Promise<string> {
    const rows = await tx.query<{ organizationId: string }>(
      `SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`,
      [workspaceId],
    );
    return rows[0]?.organizationId ?? '';
  }

  /** HR trigger for the same sweep (manual "close stale sessions" button). */
  async autoCloseAsHr(actor: Actor, workspaceId: string) {
    await this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
    });
    return this.autoCloseOpenSessions(workspaceId);
  }
}

export type { SessionRow };
