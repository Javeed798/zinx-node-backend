import type { CalendarProvider } from './calendar-provider.js';
import { GoogleCalendarProvider } from './google-calendar.provider.js';
import { MicrosoftCalendarProvider } from './microsoft-calendar.provider.js';

const env = (name: string) => process.env[name]?.trim() || null;

/**
 * Providers with OAuth credentials configured. Google falls back to the sign-in client
 * (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) when no calendar-specific client is set.
 */
export function calendarProvidersFromEnv(): CalendarProvider[] {
  const providers: CalendarProvider[] = [];
  const googleId = env('CALENDAR_GOOGLE_CLIENT_ID') ?? env('GOOGLE_CLIENT_ID');
  const googleSecret = env('CALENDAR_GOOGLE_CLIENT_SECRET') ?? env('GOOGLE_CLIENT_SECRET');
  if (googleId && googleSecret) providers.push(new GoogleCalendarProvider(googleId, googleSecret));
  const msId = env('CALENDAR_MICROSOFT_CLIENT_ID');
  const msSecret = env('CALENDAR_MICROSOFT_CLIENT_SECRET');
  if (msId && msSecret) providers.push(new MicrosoftCalendarProvider(msId, msSecret, env('CALENDAR_MICROSOFT_TENANT') ?? 'common'));
  return providers;
}
