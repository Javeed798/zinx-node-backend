import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import type { MembershipRole } from '../types/actor.js';
import type { SeatType } from '../types/nav.js';
import { BaseAggregateRoot } from './base-aggregate-root.js';
import type { BaseEntityProps } from './base-entity.js';

export class Member extends BaseAggregateRoot<string> {
  private constructor(
    props: BaseEntityProps<string>,
    private readonly _workspaceId: string,
    private readonly _userId: string,
    private _role: MembershipRole,
    private _seatType: SeatType,
  ) {
    super(props);
  }

  get workspaceId(): string {
    return this._workspaceId;
  }

  get userId(): string {
    return this._userId;
  }

  get role(): MembershipRole {
    return this._role;
  }

  get seatType(): SeatType {
    return this._seatType;
  }

  static grant(
    input: {
      workspaceId: string;
      userId: string;
      role: MembershipRole;
      seatType?: SeatType;
    },
    clock: Clock,
  ): Member {
    const now = clock.now();
    const member = new Member(
      {
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      },
      input.workspaceId,
      input.userId,
      input.role,
      input.seatType ?? 'full',
    );

    member.raise({
      eventId: randomUUID(),
      eventType: 'core.member.granted',
      occurredAt: now,
    });
    return member;
  }

  static rehydrate(
    props: BaseEntityProps<string>,
    fields: {
      workspaceId: string;
      userId: string;
      role: MembershipRole;
      seatType: SeatType;
    },
  ): Member {
    return new Member(
      props,
      fields.workspaceId,
      fields.userId,
      fields.role,
      fields.seatType,
    );
  }
}
