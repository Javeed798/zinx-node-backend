import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { DomainError } from '../errors/domain-error.js';
import { BaseAggregateRoot } from './base-aggregate-root.js';
import type { BaseEntityProps } from './base-entity.js';
import { User } from './user.js';

export class Invitation extends BaseAggregateRoot<string> {
  private constructor(
    props: BaseEntityProps<string>,
    private readonly _email: string,
    private readonly _organizationId: string,
    private readonly _roleId: string,
    private readonly _invitedBy: string,
    private _createdUserId: string | null,
    private _tokenHash: string,
    private readonly _passwordHash: string,
    private _expiresAt: Date,
    private _acceptedAt: Date | null,
    private _revokedAt: Date | null,
    private readonly _workspaceIds: string[],
  ) {
    super(props);
  }

  get email(): string {
    return this._email;
  }

  get organizationId(): string {
    return this._organizationId;
  }

  get roleId(): string {
    return this._roleId;
  }

  get invitedBy(): string {
    return this._invitedBy;
  }

  get createdUserId(): string | null {
    return this._createdUserId;
  }

  get tokenHash(): string {
    return this._tokenHash;
  }

  get passwordHash(): string {
    return this._passwordHash;
  }

  get expiresAt(): Date {
    return this._expiresAt;
  }

  get acceptedAt(): Date | null {
    return this._acceptedAt;
  }

  get revokedAt(): Date | null {
    return this._revokedAt;
  }

  get workspaceIds(): string[] {
    return [...this._workspaceIds];
  }

  get isPending(): boolean {
    return this._acceptedAt === null && this._revokedAt === null && !this.isDeleted;
  }

  static create(
    input: {
      email: string;
      organizationId: string;
      roleId: string;
      invitedBy: string;
      createdUserId: string | null;
      tokenHash: string;
      passwordHash: string;
      ttlSeconds: number;
      workspaceIds: string[];
    },
    clock: Clock,
  ): Invitation {
    if (input.workspaceIds.length === 0) {
      throw new DomainError(
        'WORKSPACE_REQUIRED',
        'Invite the person into at least one workspace',
      );
    }

    const now = clock.now();
    const invitation = new Invitation(
      {
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      },
      User.assertEmail(input.email),
      input.organizationId,
      input.roleId,
      input.invitedBy,
      input.createdUserId,
      input.tokenHash,
      input.passwordHash,
      new Date(now.getTime() + input.ttlSeconds * 1000),
      null,
      null,
      [...new Set(input.workspaceIds)],
    );

    invitation.raise({
      eventId: randomUUID(),
      eventType: 'core.invitation.created',
      occurredAt: now,
    });
    return invitation;
  }

  static rehydrate(
    props: BaseEntityProps<string>,
    fields: {
      email: string;
      organizationId: string;
      roleId: string;
      invitedBy: string;
      createdUserId: string | null;
      tokenHash: string;
      passwordHash: string;
      expiresAt: Date;
      acceptedAt: Date | null;
      revokedAt: Date | null;
      workspaceIds: string[];
    },
  ): Invitation {
    return new Invitation(
      props,
      fields.email,
      fields.organizationId,
      fields.roleId,
      fields.invitedBy,
      fields.createdUserId,
      fields.tokenHash,
      fields.passwordHash,
      fields.expiresAt,
      fields.acceptedAt,
      fields.revokedAt,
      fields.workspaceIds,
    );
  }

  attachCreatedUser(userId: string, clock: Clock): void {
    this._createdUserId = userId;
    this.touch(clock.now());
  }

  assertAcceptable(now: Date): void {
    if (!this.isPending) {
      throw new DomainError('INVITATION_CLOSED', 'This invitation is no longer open');
    }

    if (this._expiresAt <= now) {
      throw new DomainError('INVITATION_EXPIRED', 'This invitation has expired');
    }
  }

  accept(clock: Clock): void {
    this.assertAcceptable(clock.now());
    const now = clock.now();
    this._acceptedAt = now;
    this.touch(now);
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.invitation.accepted',
      occurredAt: now,
    });
  }

  reissue(input: { tokenHash: string; ttlSeconds: number }, clock: Clock): void {
    if (!this.isPending) {
      throw new DomainError('INVITATION_CLOSED', 'This invitation is no longer open');
    }

    const now = clock.now();
    this._tokenHash = input.tokenHash;
    this._expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
    this.touch(now);
  }

  revoke(clock: Clock): void {
    if (!this.isPending) {
      throw new DomainError('INVITATION_CLOSED', 'This invitation is no longer open');
    }

    const now = clock.now();
    this._revokedAt = now;
    this.touch(now);
  }
}
