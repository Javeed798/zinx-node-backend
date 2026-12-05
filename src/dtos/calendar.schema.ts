import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoDateTime = z.string().datetime({ offset: true });

export const calendarRangeQuerySchema = z.object({
  from: isoDate,
  to: isoDate,
});
export type CalendarRangeQuery = z.output<typeof calendarRangeQuerySchema>;

export const calendarEventTypeSchema = z.enum(['meeting', 'schedule', 'focus', 'block']);
export type CalendarEventType = z.output<typeof calendarEventTypeSchema>;

const calendarEventBodyFieldsSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional().nullable(),
  eventType: calendarEventTypeSchema.optional(),
  startsAt: isoDateTime,
  endsAt: isoDateTime,
  allDay: z.boolean().optional(),
  location: z.string().trim().max(500).optional().nullable(),
  meetingUrl: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .nullable()
    .refine((v) => v === null || v === undefined || v === '' || /^https?:\/\//i.test(v), {
      message: 'Meeting link must be a valid http(s) URL',
    }),
  visibility: z.enum(['private', 'workspace']).optional(),
  projectId: z.string().uuid().optional().nullable(),
  attendeeUserIds: z.array(z.string().uuid()).max(50).optional(),
});

function endAfterStart(v: { startsAt?: string; endsAt?: string }): boolean {
  if (v.startsAt === undefined || v.endsAt === undefined) return true;
  return new Date(v.endsAt).getTime() > new Date(v.startsAt).getTime();
}

export const createCalendarEventBodySchema = calendarEventBodyFieldsSchema.refine(endAfterStart, {
  message: 'End must be after start',
  path: ['endsAt'],
});
export type CreateCalendarEventBody = z.output<typeof createCalendarEventBodySchema>;

export const updateCalendarEventBodySchema = calendarEventBodyFieldsSchema
  .partial()
  .extend({
    status: z.enum(['confirmed', 'cancelled']).optional(),
  })
  .refine(endAfterStart, {
    message: 'End must be after start',
    path: ['endsAt'],
  });
export type UpdateCalendarEventBody = z.output<typeof updateCalendarEventBodySchema>;
