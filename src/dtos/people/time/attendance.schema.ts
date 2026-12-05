import { z } from 'zod';

import { isValidTimeZone } from '../../../services/people/time/time-clock.js';

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24 hour)');
const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
const note = z
  .string()
  .trim()
  .max(500)
  .transform((value) => (value.length === 0 ? null : value))
  .nullable()
  .optional();

export const settingsBodySchema = z
  .object({
    timezone: z.string().trim().min(1).max(64).refine(isValidTimeZone, 'Unknown time zone').optional(),
    geofencingEnabled: z.boolean().optional(),
    geofenceRadiusMeters: z.number().int().min(10).max(100_000).optional(),
    geofenceCenterLat: latitude.nullable().optional(),
    geofenceCenterLng: longitude.nullable().optional(),
    gracePeriodMinutes: z.number().int().min(0).max(240).optional(),
    defaultShiftStart: hhmm.optional(),
    defaultShiftEnd: hhmm.optional(),
    workingDays: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7)
      .transform((days) => [...new Set(days)].sort())
      .optional(),
    earlyDepartureFlagMinutes: z.number().int().min(0).max(480).optional(),
    excessiveBreakMinutes: z.number().int().min(5).max(600).optional(),
    autoCloseAfterHours: z.number().int().min(1).max(48).optional(),
    allowQr: z.boolean().optional(),
    allowBiometric: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type SettingsBody = z.infer<typeof settingsBodySchema>;

export const startBodySchema = z
  .object({
    latitude: latitude.optional(),
    longitude: longitude.optional(),
    deviceId: z.string().trim().max(120).optional(),
  })
  .default({});
export type StartBody = z.infer<typeof startBodySchema>;

export const stopBodySchema = z
  .object({ latitude: latitude.optional(), longitude: longitude.optional() })
  .default({});
export type StopBody = z.infer<typeof stopBodySchema>;

export const breakStartBodySchema = z
  .object({ kind: z.enum(['break', 'lunch', 'coffee', 'personal', 'other']).optional() })
  .default({});

export const qrCheckinBodySchema = z.object({
  token: z.string().trim().min(4).max(200),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
  deviceId: z.string().trim().max(120).optional(),
});
export type QrCheckinBody = z.infer<typeof qrCheckinBodySchema>;

export const biometricCheckinBodySchema = z.object({
  deviceId: z.string().trim().min(1).max(120),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
});
export type BiometricCheckinBody = z.infer<typeof biometricCheckinBodySchema>;

export const recordsQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  status: z.enum(['present', 'absent', 'leave', 'holiday', 'weekend']).optional(),
  /** `mine` (default) or `all` = everyone the caller may see. */
  scope: z.enum(['mine', 'all']).optional(),
});
export type RecordsQuery = z.infer<typeof recordsQuerySchema>;

export const correctionBodySchema = z
  .object({
    employeeId: z.uuid().optional(),
    date: isoDate.optional(),
    dates: z.array(isoDate).min(1).max(31).optional(),
    startTime: hhmm.nullable().optional(),
    endTime: hhmm.nullable().optional(),
    reason: z.string().trim().min(3).max(1000),
    device: z.string().trim().max(200).optional(),
    geo: z.string().trim().max(200).optional(),
  })
  .refine((value) => value.date !== undefined || value.dates !== undefined, {
    message: 'Provide a date or a list of dates',
    path: ['date'],
  })
  .refine((value) => Boolean(value.startTime) || Boolean(value.endTime), {
    message: 'Provide the corrected start time, end time, or both',
    path: ['startTime'],
  })
  .refine(
    (value) =>
      !value.startTime || !value.endTime || value.startTime !== value.endTime,
    { message: 'Start and end cannot be the same', path: ['endTime'] },
  );
export type CorrectionBody = z.infer<typeof correctionBodySchema>;

export const correctionListQuerySchema = z.object({
  /** `mine` = my own requests, `review` = ones I can approve. */
  view: z.enum(['mine', 'review']).optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  employeeId: z.uuid().optional(),
});
export type CorrectionListQuery = z.infer<typeof correctionListQuerySchema>;

export const decisionBodySchema = z.object({ note: note }).default({});
export type DecisionBody = z.infer<typeof decisionBodySchema>;

export const anomalyKinds = [
  'late_arrival',
  'early_departure',
  'missed_punch',
  'excessive_break',
  'pattern_anomaly',
  'absent',
  'long_session',
  'overtime',
  'geofence',
] as const;

export const anomalyListQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  kind: z.enum(anomalyKinds).optional(),
  resolved: z.enum(['true', 'false']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type AnomalyListQuery = z.infer<typeof anomalyListQuerySchema>;

export const createAnomalyBodySchema = z.object({
  employeeId: z.uuid(),
  date: isoDate,
  kind: z.enum(anomalyKinds),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  description: z.string().trim().min(3).max(500),
});
export type CreateAnomalyBody = z.infer<typeof createAnomalyBodySchema>;

export const resolveAnomalyBodySchema = z
  .object({ resolved: z.boolean().optional(), note })
  .default({});
export type ResolveAnomalyBody = z.infer<typeof resolveAnomalyBodySchema>;

export const scanBodySchema = z
  .object({ from: isoDate.optional(), to: isoDate.optional() })
  .default({});
export type ScanBody = z.infer<typeof scanBodySchema>;

export const analyticsQuerySchema = z.object({
  period: z.enum(['week', 'month', 'year']).optional(),
  departmentId: z.uuid().optional(),
  employeeId: z.uuid().optional(),
});
export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>;

export const reportQuerySchema = z.object({
  period: z.enum(['daily', 'weekly', 'monthly']).optional(),
  employeeId: z.union([z.uuid(), z.literal('all')]).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type ReportQuery = z.infer<typeof reportQuerySchema>;

export const exportQuerySchema = z.object({
  format: z.enum(['csv', 'json']).optional(),
  startDate: isoDate.optional(),
  endDate: isoDate.optional(),
  employeeId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
});
export type ExportQuery = z.infer<typeof exportQuerySchema>;

export const deviceBodySchema = z.object({
  kind: z.enum(['qr', 'biometric']),
  name: z.string().trim().min(1).max(80),
  /** QR stations get a random token when omitted; biometric readers need their own id. */
  code: z.string().trim().min(4).max(120).optional(),
  locationId: z.uuid().nullable().optional(),
});
export type DeviceBody = z.infer<typeof deviceBodySchema>;

export const devicePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    locationId: z.uuid().nullable().optional(),
    isActive: z.boolean().optional(),
    rotateCode: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type DevicePatch = z.infer<typeof devicePatchSchema>;

export const auditQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  action: z.string().trim().max(60).optional(),
});
export type AuditQuery = z.infer<typeof auditQuerySchema>;
