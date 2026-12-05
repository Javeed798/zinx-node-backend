import { assertAccessLevel } from '../rbac/access-level.js';
import type { AccessLevelValue } from '../types/nav.js';

export class RoleNavGrant {
  private constructor(
    readonly roleId: string,
    readonly navNodeId: string,
    readonly level: AccessLevelValue,
    readonly grantedAt: Date,
  ) {}

  static grant(
    input: { roleId: string; navNodeId: string; level: number },
    now: Date,
  ): RoleNavGrant {
    return new RoleNavGrant(
      input.roleId,
      input.navNodeId,
      assertAccessLevel(input.level),
      now,
    );
  }

  static rehydrate(fields: {
    roleId: string;
    navNodeId: string;
    level: AccessLevelValue;
    grantedAt: Date;
  }): RoleNavGrant {
    return new RoleNavGrant(
      fields.roleId,
      fields.navNodeId,
      fields.level,
      fields.grantedAt,
    );
  }
}
