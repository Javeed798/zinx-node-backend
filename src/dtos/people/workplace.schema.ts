import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

const locationFields = {
  name: z.string().trim().min(1).max(120),
  address: optionalText(300),
  city: optionalText(100),
  state: optionalText(100),
  country: optionalText(100),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  radiusMeters: z.number().int().min(10).max(100_000).optional(),
  isActive: z.boolean().optional(),
  isAttendanceAllowed: z.boolean().optional(),
};

const coordinatesPaired = (value: { latitude?: number | null; longitude?: number | null }) =>
  (value.latitude === undefined) === (value.longitude === undefined) &&
  (value.latitude === null) === (value.longitude === null);

export const createLocationBodySchema = z
  .object(locationFields)
  .refine(coordinatesPaired, 'Latitude and longitude go together');

export const updateLocationBodySchema = z
  .object({ ...locationFields, name: locationFields.name.optional() })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update')
  .refine(coordinatesPaired, 'Latitude and longitude go together');

const holidayFields = {
  name: z.string().trim().min(1).max(120),
  date: isoDate,
  kind: z.enum(['public', 'company', 'optional']).optional(),
  description: optionalText(500),
  isRecurring: z.boolean().optional(),
};

export const createHolidayBodySchema = z.object(holidayFields);

export const updateHolidayBodySchema = z
  .object({ ...holidayFields, name: holidayFields.name.optional(), date: holidayFields.date.optional() })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');

export const listHolidaysQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

export const listLocationsQuerySchema = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

export type CreateLocationBody = z.infer<typeof createLocationBodySchema>;
export type UpdateLocationBody = z.infer<typeof updateLocationBodySchema>;
export type CreateHolidayBody = z.infer<typeof createHolidayBodySchema>;
export type UpdateHolidayBody = z.infer<typeof updateHolidayBodySchema>;
