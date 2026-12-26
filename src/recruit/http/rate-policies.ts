import type { RatePolicy } from '../../platform/ratelimit/gcra.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Rate policies for the internet-facing recruiting surface, in one place so they can be reviewed
 * together. Limits are sized so a real candidate never meets them, while scripted abuse
 * (credential stuffing, application spam, scraping, upload flooding) is cut off early.
 */
export const RECRUIT_RATE_POLICIES = {
  /** Every `/api/v1/careers` request, per IP: a ceiling against floods and scraping. */
  careersPublic: { name: 'careers.public', limit: 600, windowMs: MINUTE },
  /** Sign-in / register / reset, per IP (unchanged from the original in-process limit). */
  auth: { name: 'careers.auth', limit: 30, windowMs: 10 * MINUTE },
  /** Sign-in attempts per target email, from any IP (distributed credential stuffing). */
  loginPerEmail: { name: 'careers.login-email', limit: 10, windowMs: 15 * MINUTE },
  /** Emails we send on the caller's behalf (reset, verification), per IP. */
  mail: { name: 'careers.mail', limit: 6, windowMs: 10 * MINUTE },
  /** Search and suggestions, per IP. */
  search: { name: 'careers.search', limit: 120, windowMs: MINUTE },
  /** Job applications, per candidate account. */
  apply: { name: 'careers.apply', limit: 30, windowMs: HOUR },
  /** Resume and document uploads, per candidate account. */
  upload: { name: 'careers.upload', limit: 20, windowMs: HOUR },
  /** Full data exports, per candidate account (expensive and sensitive). */
  dataExport: { name: 'careers.export', limit: 5, windowMs: HOUR },
  /** Text-message verification codes, per IP (SMS pumping: each send costs money). */
  phoneCode: { name: 'careers.phone-code', limit: 10, windowMs: HOUR },
  /** Files a candidate uploads in the interview room, per IP (the room link is not an account). */
  roomUpload: { name: 'careers.room-upload', limit: 30, windowMs: HOUR },
  /** Proctoring webcam stills, per attempt: periodic plus flagged frames, with headroom. */
  proctorSnapshot: { name: 'careers.proctor-snapshot', limit: 360, windowMs: HOUR },
  /** Proctoring heartbeats, per attempt: one every 15 s from up to two tabs, with headroom. */
  proctorHeartbeat: { name: 'careers.proctor-heartbeat', limit: 720, windowMs: HOUR },
  /** Careers-site analytics beacons, per IP: a few per page view, with headroom for browsing sessions. */
  careersTrack: { name: 'careers.track', limit: 120, windowMs: 10 * MINUTE },
  /** Token-link forms (surveys, background consent, references), per IP: guessing tokens is pointless but cheap. */
  tokenForms: { name: 'careers.token-forms', limit: 60, windowMs: 10 * MINUTE },
} as const satisfies Record<string, RatePolicy>;
