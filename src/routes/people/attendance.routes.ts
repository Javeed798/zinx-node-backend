import { Router } from 'express';

import type { AnomalyController } from '../../controllers/people/time/anomaly.controller.js';
import type { AttendanceAnalyticsController } from '../../controllers/people/time/attendance-analytics.controller.js';
import type { AttendanceClockController } from '../../controllers/people/time/attendance-clock.controller.js';
import type { AttendanceCorrectionController } from '../../controllers/people/time/attendance-correction.controller.js';
import type { AttendanceRecordController } from '../../controllers/people/time/attendance-record.controller.js';
import type { AttendanceSettingsController } from '../../controllers/people/time/attendance-settings.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { ATTENDANCE_SLUG } from '../../services/people/time/time-access.js';

/** Mounted under `/workspaces/:workspaceId/people` at `/attendance`. */
export class AttendanceRoutes {
  readonly router: Router;

  constructor(
    settings: AttendanceSettingsController,
    clock: AttendanceClockController,
    records: AttendanceRecordController,
    corrections: AttendanceCorrectionController,
    analytics: AttendanceAnalyticsController,
    anomalies: AnomalyController,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(ATTENDANCE_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(ATTENDANCE_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/attendance';

    r.get(`${base}/settings`, read, settings.getSettings);
    r.put(`${base}/settings`, hr, settings.updateSettings);

    r.get(`${base}/devices`, hr, settings.listDevices);
    r.post(`${base}/devices`, hr, settings.createDevice);
    r.patch(`${base}/devices/:deviceId`, hr, settings.updateDevice);
    r.delete(`${base}/devices/:deviceId`, hr, settings.deleteDevice);

    r.get(`${base}/audit`, hr, settings.audit);

    r.get(`${base}/status`, read, clock.status);
    r.post(`${base}/start`, read, clock.start);
    r.post(`${base}/stop`, read, clock.stop);
    r.post(`${base}/breaks/start`, read, clock.startBreak);
    r.post(`${base}/breaks/stop`, read, clock.stopBreak);
    r.post(`${base}/check-in/qr`, read, clock.qrCheckin);
    r.post(`${base}/check-in/biometric`, read, clock.biometricCheckin);

    r.get(`${base}/live`, read, records.live);
    r.get(`${base}/manager-dashboard`, read, records.managerDashboard);

    r.get(`${base}/records`, read, records.listRecords);
    r.get(`${base}/records/:recordId`, read, records.recordDetail);
    r.get(`${base}/sessions/:sessionId`, read, records.sessionDetail);

    r.get(`${base}/corrections`, read, corrections.list);
    r.post(`${base}/corrections`, read, corrections.create);
    r.post(`${base}/corrections/:correctionId/approve`, read, corrections.approve);
    r.post(`${base}/corrections/:correctionId/reject`, read, corrections.reject);
    r.post(`${base}/corrections/:correctionId/cancel`, read, corrections.cancel);

    r.get(`${base}/anomalies`, read, anomalies.list);
    r.post(`${base}/anomalies`, hr, anomalies.create);
    r.post(`${base}/anomalies/scan`, hr, anomalies.scan);
    r.patch(`${base}/anomalies/:anomalyId`, read, anomalies.resolve);

    r.get(`${base}/analytics`, read, analytics.analytics);
    r.get(`${base}/reports`, read, analytics.report);
    r.get(`${base}/export`, read, analytics.export);

    r.post(`${base}/auto-close`, hr, clock.autoClose);
  }
}
