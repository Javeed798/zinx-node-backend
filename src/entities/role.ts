import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { DomainError } from '../errors/domain-error.js';
import { BaseAggregateRoot } from './base-aggregate-root.js';
import type { BaseEntityProps } from './base-entity.js';

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class Role extends BaseAggregateRoot<string> {
  private constructor(
    props: BaseEntityProps<string>,
    private _slug: string,
    private _name: string,
    private _description: string | null,
    private _isSystem: boolean,
    private _organizationId: string | null,
  ) {
    super(props);
  }

  get slug(): string {
    return this._slug;
  }

  get name(): string {
    return this._name;
  }

  get description(): string | null {
    return this._description;
  }

  get isSystem(): boolean {
    return this._isSystem;
  }

  get organizationId(): string | null {
    return this._organizationId;
  }

  get isPlatform(): boolean {
    return !this._isSystem && this._organizationId === null;
  }

  static create(
    input: {
      slug: string;
      name: string;
      description?: string | null;
      isSystem?: boolean;
      isPlatform?: boolean;
      organizationId?: string | null;
    },
    clock: Clock,
  ): Role {
    const isSystem = input.isSystem === true;
    const isPlatform = input.isPlatform === true;
    const organizationId =
      isSystem || isPlatform ? null : (input.organizationId ?? null);

    if (!isSystem && !isPlatform && organizationId === null) {
      throw new DomainError(
        'ORGANIZATION_REQUIRED',
        'Custom roles belong to one organization',
      );
    }

    const now = clock.now();
    const role = new Role(
      {
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      },
      Role.assertSlug(input.slug),
      Role.assertName(input.name),
      Role.assertDescription(input.description ?? null),
      isSystem,
      organizationId,
    );

    role.raise({
      eventId: randomUUID(),
      eventType: 'core.role.created',
      occurredAt: now,
    });
    return role;
  }

  static rehydrate(
    props: BaseEntityProps<string>,
    fields: {
      slug: string;
      name: string;
      description: string | null;
      isSystem: boolean;
      organizationId: string | null;
    },
  ): Role {
    return new Role(
      props,
      fields.slug,
      fields.name,
      fields.description,
      fields.isSystem,
      fields.organizationId,
    );
  }

  adoptAsSystem(clock: Clock): void {
    this.assertAlive();
    if (this._isSystem && this._organizationId === null) {
      return;
    }

    this._isSystem = true;
    this._organizationId = null;
    this.touch(clock.now());
  }

  applyDetails(
    input: { name?: string; description?: string | null },
    clock: Clock,
  ): void {
    this.assertAlive();
    let changed = false;

    if (input.name !== undefined) {
      const clean = Role.assertName(input.name);
      if (clean !== this._name) {
        this._name = clean;
        changed = true;
      }
    }

    if (input.description !== undefined) {
      const clean = Role.assertDescription(input.description);
      if (clean !== this._description) {
        this._description = clean;
        changed = true;
      }
    }

    if (changed) {
      this.touch(clock.now());
    }
  }

  archive(clock: Clock): void {
    if (this._isSystem) {
      throw new DomainError('SYSTEM_ROLE', 'System roles cannot be archived', {
        id: this.id,
      });
    }

    this.markDeleted(clock.now());
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.role.deleted',
      occurredAt: clock.now(),
    });
  }

  restore(clock: Clock): void {
    this.markRestored(clock.now());
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.role.restored',
      occurredAt: clock.now(),
    });
  }

  private assertAlive(): void {
    if (this.isDeleted) {
      throw new DomainError('ROLE_DELETED', 'Role has been deleted', {
        id: this.id,
      });
    }
  }

  static assertSlug(slug: string): string {
    const normalised = slug.trim().toLowerCase();

    if (
      normalised.length < 2 ||
      normalised.length > 50 ||
      !SLUG_PATTERN.test(normalised)
    ) {
      throw new DomainError(
        'INVALID_SLUG',
        'Slug must be 2–50 characters of lowercase letters, numbers, and hyphens',
      );
    }

    return normalised;
  }

  static assertName(name: string): string {
    const trimmed = name.trim();

    if (trimmed.length < 2 || trimmed.length > 80) {
      throw new DomainError(
        'INVALID_NAME',
        'Role name must be between 2 and 80 characters',
      );
    }

    return trimmed;
  }

  static assertDescription(description: string | null): string | null {
    if (description === null) {
      return null;
    }

    const trimmed = description.trim();

    if (trimmed.length === 0) {
      return null;
    }

    if (trimmed.length > 240) {
      throw new DomainError(
        'INVALID_DESCRIPTION',
        'Description must be at most 240 characters',
      );
    }

    return trimmed;
  }
}
