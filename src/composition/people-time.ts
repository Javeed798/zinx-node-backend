import type { Router } from 'express';

import { AnomalyController } from '../controllers/people/time/anomaly.controller.js';
import { AttendanceAnalyticsController } from '../controllers/people/time/attendance-analytics.controller.js';
import { AttendanceClockController } from '../controllers/people/time/attendance-clock.controller.js';
import { AttendanceCorrectionController } from '../controllers/people/time/attendance-correction.controller.js';
import { AttendanceRecordController } from '../controllers/people/time/attendance-record.controller.js';
import { AttendanceSettingsController } from '../controllers/people/time/attendance-settings.controller.js';
import { OvertimeController } from '../controllers/people/time/overtime.controller.js';
import { ShiftController } from '../controllers/people/time/shift.controller.js';
import { TimesheetController } from '../controllers/people/time/timesheet.controller.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AttendanceRoutes } from '../routes/people/attendance.routes.js';
import { OvertimeRoutes } from '../routes/people/overtime.routes.js';
import { ShiftRoutes } from '../routes/people/shift.routes.js';
import { TimesheetRoutes } from '../routes/people/timesheet.routes.js';
import { AnomalyService } from '../services/people/time/anomaly.service.js';
import { AttendanceAnalyticsService } from '../services/people/time/attendance-analytics.service.js';
import type { AttendanceClockService } from '../services/people/time/attendance-clock.service.js';
import { AttendanceClockService as AttendanceClockServiceImpl } from '../services/people/time/attendance-clock.service.js';
import { AttendanceCorrectionService } from '../services/people/time/attendance-correction.service.js';
import { AttendanceRecordService } from '../services/people/time/attendance-record.service.js';
import { AttendanceSettingsService } from '../services/people/time/attendance-settings.service.js';
import { OvertimeService } from '../services/people/time/overtime.service.js';
import { ShiftSwapService } from '../services/people/time/shift-swap.service.js';
import { ShiftService } from '../services/people/time/shift.service.js';
import { exitParticipants } from '../services/people/employee-exit.js';
import { TimeAccess } from '../services/people/time/time-access.js';
import { TimesheetService } from '../services/people/time/timesheet.service.js';
import type { EmployeeService } from '../services/people/employee.service.js';
import type { PeopleAccess } from '../services/people/people-access.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';

export type TimeModule = {
  readonly routers: Router[];
  readonly clock: AttendanceClockService;
  readonly anomalies: AnomalyService;
};

/** People > Time: attendance, shifts, timesheets, overtime. */
export function createTimeModule(deps: {
  sql: UnitOfWork;
  permit: RequirePermissionFactory;
  access: PeopleAccess;
  notifier: PeopleNotifier;
  employees: EmployeeService;
}): TimeModule {
  const { sql, permit, notifier, employees } = deps;
  const access = new TimeAccess(deps.access);

  const anomalies = new AnomalyService(sql, access);
  const clock = new AttendanceClockServiceImpl(sql, access, anomalies, notifier, employees);
  const corrections = new AttendanceCorrectionService(sql, access, anomalies, notifier);
  const settings = new AttendanceSettingsService(sql, access);
  const records = new AttendanceRecordService(sql, access);
  const analytics = new AttendanceAnalyticsService(sql, access);
  const shifts = new ShiftService(sql, access, notifier);
  const swaps = new ShiftSwapService(sql, access, notifier);
  const timesheets = new TimesheetService(sql, access, notifier);
  const overtime = new OvertimeService(sql, access, notifier);
  exitParticipants.register({
    name: 'people.shifts',
    async onExit(tx, ctx) {
      const changed = await shifts.endForExit(tx, ctx.workspaceId, ctx.employeeId, ctx.leaveDate);
      return changed ? { step: 'shifts', done: changed, summary: `Rota cleared after ${ctx.leaveDate}.` } : null;
    },
  });

  const routers = [
    new AttendanceRoutes(
      new AttendanceSettingsController(settings),
      new AttendanceClockController(clock),
      new AttendanceRecordController(records),
      new AttendanceCorrectionController(corrections),
      new AttendanceAnalyticsController(analytics),
      new AnomalyController(anomalies),
      permit,
    ).router,
    new ShiftRoutes(new ShiftController(shifts, swaps), permit).router,
    new TimesheetRoutes(new TimesheetController(timesheets), permit).router,
    new OvertimeRoutes(new OvertimeController(overtime), permit).router,
  ];

  return { routers, clock, anomalies };
}
