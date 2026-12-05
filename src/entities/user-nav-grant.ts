import { assertAccessLevel } from '../rbac/access-level.js';
import type { AccessLevelValue } from '../types/nav.js';

export class UserNavGrant {
  private constructor(
    readonly userId: string,
    readonly navNodeId: string,
    readonly level: AccessLevelValue,
    readonly grantedBy: string | null,
    readonly grantedAt: Date,
  ) {}

  static grant(
    input: {
      userId: string;
      navNodeId: string;
      level: number;
      grantedBy?: string | null;
    },
    now: Date,
  ): UserNavGrant {
    return new UserNavGrant(
      input.userId,
      input.navNodeId,
      assertAccessLevel(input.level),
      input.grantedBy ?? null,
      now,
    );
  }

  static rehydrate(fields: {
    userId: string;
    navNodeId: string;
    level: AccessLevelValue;
    grantedBy: string | null;
    grantedAt: Date;
  }): UserNavGrant {
    return new UserNavGrant(
      fields.userId,
      fields.navNodeId,
      fields.level,
      fields.grantedBy,
      fields.grantedAt,
    );
  }
}
