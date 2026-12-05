import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { DomainError } from '../errors/domain-error.js';
import {
  ORGANIZATION_TYPES,
  type OrganizationType,
} from '../types/organization.js';
import { BaseAggregateRoot } from './base-aggregate-root.js';
import type { BaseEntityProps } from './base-entity.js';

export class Organization extends BaseAggregateRoot<string> {
  private constructor(
    props: BaseEntityProps<string>,
    private _name: string,
    private _type: OrganizationType,
    private _memberCount: number,
    private readonly _ownerUserId: string,
    private _timezone: string,
  ) {
    super(props);
  }

  get name(): string {
    return this._name;
  }

  get type(): OrganizationType {
    return this._type;
  }

  get memberCount(): number {
    return this._memberCount;
  }

  get ownerUserId(): string {
    return this._ownerUserId;
  }

  get timezone(): string {
    return this._timezone;
  }

  static create(
    input: {
      name: string;
      type: OrganizationType;
      memberCount: number;
      ownerUserId: string;
      timezone?: string;
    },
    clock: Clock,
  ): Organization {
    const now = clock.now();
    const organization = new Organization(
      {
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      },
      Organization.assertName(input.name),
      Organization.assertType(input.type),
      Organization.assertMemberCount(input.memberCount),
      input.ownerUserId,
      Organization.assertTimezone(input.timezone ?? 'UTC'),
    );

    organization.raise({
      eventId: randomUUID(),
      eventType: 'core.organization.created',
      occurredAt: now,
    });
    return organization;
  }

  static rehydrate(
    props: BaseEntityProps<string>,
    fields: {
      name: string;
      type: OrganizationType;
      memberCount: number;
      ownerUserId: string;
      timezone: string;
    },
  ): Organization {
    return new Organization(
      props,
      fields.name,
      fields.type,
      fields.memberCount,
      fields.ownerUserId,
      fields.timezone,
    );
  }

  applyDetails(
    input: {
      name?: string;
      type?: OrganizationType;
      memberCount?: number;
      timezone?: string;
    },
    clock: Clock,
  ): void {
    this.assertAlive();
    let changed = false;
    const now = clock.now();

    if (input.name !== undefined) {
      const clean = Organization.assertName(input.name);
      if (clean !== this._name) {
        this._name = clean;
        changed = true;
      }
    }

    if (input.type !== undefined) {
      const clean = Organization.assertType(input.type);
      if (clean !== this._type) {
        this._type = clean;
        changed = true;
      }
    }

    if (input.memberCount !== undefined) {
      const clean = Organization.assertMemberCount(input.memberCount);
      if (clean !== this._memberCount) {
        this._memberCount = clean;
        changed = true;
      }
    }

    if (input.timezone !== undefined) {
      const clean = Organization.assertTimezone(input.timezone);
      if (clean !== this._timezone) {
        this._timezone = clean;
        changed = true;
      }
    }

    if (changed) {
      this.touch(now);
    }
  }

  private assertAlive(): void {
    if (this.isDeleted) {
      throw new DomainError(
        'ORGANIZATION_DELETED',
        'Organization has been deleted',
        { id: this.id },
      );
    }
  }

  static assertName(name: string): string {
    const trimmed = name.trim();

    if (trimmed.length < 2 || trimmed.length > 80) {
      throw new DomainError(
        'INVALID_NAME',
        'Organization name must be between 2 and 80 characters',
      );
    }

    return trimmed;
  }

  static assertType(type: string): OrganizationType {
    if (!ORGANIZATION_TYPES.includes(type as OrganizationType)) {
      throw new DomainError(
        'INVALID_ORGANIZATION_TYPE',
        'Organization type must be company, agency, nonprofit, freelance, or other',
        { type },
      );
    }

    return type as OrganizationType;
  }

  static assertMemberCount(memberCount: number): number {
    if (!Number.isInteger(memberCount) || memberCount < 1 || memberCount > 10000) {
      throw new DomainError(
        'INVALID_MEMBER_COUNT',
        'Number of members must be a whole number between 1 and 10000',
        { memberCount },
      );
    }

    return memberCount;
  }

  static assertTimezone(timezone: string): string {
    const trimmed = timezone.trim();

    try {
      Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    } catch {
      throw new DomainError('INVALID_TIMEZONE', 'Timezone must be a valid IANA name');
    }

    return trimmed;
  }
}
