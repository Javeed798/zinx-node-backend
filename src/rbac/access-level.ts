import { DomainError } from '../errors/domain-error.js';
import type { AccessLevelValue } from '../types/nav.js';

/**
 * Permission levels are thresholds, not independent flags. A single level per
 * grant answers every question: a grantee whose effective level is >= the level
 * required by an action may perform it. Higher levels subsume lower ones.
 *
 *   READ   (100)  can view
 *   WRITE  (300)  can view + create
 *   UPDATE (500)  can view + create + edit
 *   DELETE (800)  can view + create + edit + delete
 *   ALL    (1000) unrestricted
 */
export const AccessLevel = {
  READ: 100,
  WRITE: 300,
  UPDATE: 500,
  DELETE: 800,
  ALL: 1000,
} as const;

export const ACCESS_LEVELS: readonly AccessLevelValue[] = [100, 300, 500, 800, 1000];

export function assertAccessLevel(level: number): AccessLevelValue {
  if (!ACCESS_LEVELS.includes(level as AccessLevelValue)) {
    throw new DomainError(
      'INVALID_ACCESS_LEVEL',
      'Level must be one of 100, 300, 500, 800, 1000',
      { level },
    );
  }

  return level as AccessLevelValue;
}
