import { AppError } from './app-error.js';

/** SQLSTATEs that mean "the same request may succeed if retried shortly". */
const TRANSIENT: Readonly<Record<string, { code: string; message: string }>> = {
  '40001': { code: 'DB_SERIALIZATION_CONFLICT', message: 'Another change to the same records happened at the same time. Please retry.' },
  '40P01': { code: 'DB_DEADLOCK', message: 'Another change to the same records happened at the same time. Please retry.' },
  '55P03': { code: 'DB_BUSY', message: 'Those records are busy with another change. Please retry in a moment.' },
  '57014': { code: 'DB_TIMEOUT', message: 'The request took too long and was cancelled. Please retry or narrow it down.' },
  '25P03': { code: 'DB_TIMEOUT', message: 'The request took too long and was cancelled. Please retry.' },
  '53300': { code: 'DB_UNAVAILABLE', message: 'The service is busy. Please retry in a moment.' },
  '57P01': { code: 'DB_UNAVAILABLE', message: 'The database restarted. Please retry.' },
};

/** Integrity violations that reached the database without a friendlier domain check. */
const INTEGRITY: Readonly<Record<string, { code: string; message: string; status: number }>> = {
  '23505': { code: 'DUPLICATE', message: 'A record with the same unique value already exists.', status: 409 },
  '23503': { code: 'REFERENCE_CONFLICT', message: 'This refers to, or is referred to by, a record that does not allow the change.', status: 409 },
  '23514': { code: 'CONSTRAINT_VIOLATION', message: 'The change breaks a data rule.', status: 422 },
  '23502': { code: 'CONSTRAINT_VIOLATION', message: 'A required value is missing.', status: 422 },
  '22P02': { code: 'INVALID_VALUE', message: 'A value has the wrong format.', status: 400 },
  '22003': { code: 'INVALID_VALUE', message: 'A number is out of range.', status: 400 },
};

const RETRY_AFTER_SECONDS = 1;

function sqlState(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  // pg errors carry a 5-character SQLSTATE plus a severity; AppError codes are longer words.
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && 'severity' in error ? code : null;
}

/**
 * Translates a Postgres error into a problem response instead of a bare 500. Table, column and
 * constraint names are never echoed to the client.
 */
export function fromDatabaseError(error: unknown): AppError | null {
  const state = sqlState(error);
  if (!state) return null;
  const transient = TRANSIENT[state];
  if (transient) return new AppError(transient.code, transient.message, 503, { retryable: true, retryAfterSeconds: RETRY_AFTER_SECONDS });
  const integrity = INTEGRITY[state];
  if (integrity) return new AppError(integrity.code, integrity.message, integrity.status);
  return null;
}
