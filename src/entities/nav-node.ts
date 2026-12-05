import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { DomainError } from '../errors/domain-error.js';
import type { NavNodeType } from '../types/nav.js';
import { BaseAggregateRoot } from './base-aggregate-root.js';
import type { BaseEntityProps } from './base-entity.js';

const SLUG_PATTERN = /^[a-z0-9]+(?:[-.][a-z0-9]+)*$/;

export class NavNode extends BaseAggregateRoot<string> {
  private constructor(
    props: BaseEntityProps<string>,
    private _parentId: string | null,
    private readonly _type: NavNodeType,
    private _slug: string,
    private _name: string,
    private _icon: string | null,
    private _href: string | null,
    private _position: number,
    private _isActive: boolean,
  ) {
    super(props);
  }

  get parentId(): string | null {
    return this._parentId;
  }

  get type(): NavNodeType {
    return this._type;
  }

  get slug(): string {
    return this._slug;
  }

  get name(): string {
    return this._name;
  }

  get icon(): string | null {
    return this._icon;
  }

  get href(): string | null {
    return this._href;
  }

  get position(): number {
    return this._position;
  }

  get isActive(): boolean {
    return this._isActive;
  }

  static create(
    input: {
      parent: NavNode | null;
      type: NavNodeType;
      slug: string;
      name: string;
      icon?: string | null;
      href?: string | null;
      position?: number;
    },
    clock: Clock,
  ): NavNode {
    NavNode.assertParent(input.type, input.parent);
    const href = NavNode.assertHref(input.type, input.href ?? null);
    const now = clock.now();
    const node = new NavNode(
      {
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      },
      input.parent?.id ?? null,
      input.type,
      NavNode.assertSlug(input.slug),
      NavNode.assertName(input.name),
      NavNode.assertIcon(input.icon ?? null),
      href,
      NavNode.assertPosition(input.position ?? 0),
      true,
    );

    node.raise({
      eventId: randomUUID(),
      eventType: 'core.nav_node.created',
      occurredAt: now,
    });
    return node;
  }

  static rehydrate(
    props: BaseEntityProps<string>,
    fields: {
      parentId: string | null;
      type: NavNodeType;
      slug: string;
      name: string;
      icon: string | null;
      href: string | null;
      position: number;
      isActive: boolean;
    },
  ): NavNode {
    return new NavNode(
      props,
      fields.parentId,
      fields.type,
      fields.slug,
      fields.name,
      fields.icon,
      fields.href,
      fields.position,
      fields.isActive,
    );
  }

  relocate(parent: NavNode, clock?: Clock): boolean {
    NavNode.assertParent(this._type, parent);
    if (this._parentId === parent.id) {
      return false;
    }
    this.assertAlive();
    this._parentId = parent.id;
    if (clock !== undefined) {
      this.touch(clock.now());
    }
    return true;
  }

  applyDetails(
    input: {
      name?: string;
      icon?: string | null;
      href?: string | null;
      position?: number;
      isActive?: boolean;
    },
    clock: Clock,
  ): void {
    this.assertAlive();
    let changed = false;

    if (input.name !== undefined) {
      const clean = NavNode.assertName(input.name);
      if (clean !== this._name) {
        this._name = clean;
        changed = true;
      }
    }

    if (input.icon !== undefined) {
      const clean = NavNode.assertIcon(input.icon);
      if (clean !== this._icon) {
        this._icon = clean;
        changed = true;
      }
    }

    if (input.href !== undefined) {
      const clean = NavNode.assertHref(this._type, input.href);
      if (clean !== this._href) {
        this._href = clean;
        changed = true;
      }
    }

    if (input.position !== undefined) {
      const clean = NavNode.assertPosition(input.position);
      if (clean !== this._position) {
        this._position = clean;
        changed = true;
      }
    }

    if (input.isActive !== undefined && input.isActive !== this._isActive) {
      this._isActive = input.isActive;
      changed = true;
    }

    if (changed) {
      this.touch(clock.now());
    }
  }

  reorder(position: number, clock: Clock): void {
    this.assertAlive();
    const clean = NavNode.assertPosition(position);

    if (clean !== this._position) {
      this._position = clean;
      this.touch(clock.now());
    }
  }

  archive(clock: Clock): void {
    this.markDeleted(clock.now());
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.nav_node.deleted',
      occurredAt: clock.now(),
    });
  }

  restore(clock: Clock): void {
    this.markRestored(clock.now());
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.nav_node.restored',
      occurredAt: clock.now(),
    });
  }

  private assertAlive(): void {
    if (this.isDeleted) {
      throw new DomainError('NAV_NODE_DELETED', 'Navigation node has been deleted', {
        id: this.id,
      });
    }
  }

  static assertParent(type: NavNodeType, parent: NavNode | null): void {
    if (type === 'sidebar') {
      if (parent !== null) {
        throw new DomainError('INVALID_PARENT', 'A sidebar cannot have a parent');
      }
      return;
    }

    if (parent === null) {
      throw new DomainError('INVALID_PARENT', `A ${type} must have a parent`);
    }

    if (parent.isDeleted) {
      throw new DomainError('INVALID_PARENT', 'Parent node has been deleted');
    }

    const expected = type === 'subsidebar' ? 'sidebar' : 'subsidebar';

    if (parent.type !== expected) {
      throw new DomainError(
        'INVALID_PARENT',
        `A ${type} must sit under a ${expected}`,
        { parentType: parent.type },
      );
    }
  }

  static assertSlug(slug: string): string {
    const normalised = slug.trim().toLowerCase();

    if (
      normalised.length < 2 ||
      normalised.length > 80 ||
      !SLUG_PATTERN.test(normalised)
    ) {
      throw new DomainError(
        'INVALID_SLUG',
        'Slug must be 2–80 characters of lowercase letters, numbers, hyphens, and dots',
      );
    }

    return normalised;
  }

  static assertName(name: string): string {
    const trimmed = name.trim();

    if (trimmed.length < 1 || trimmed.length > 80) {
      throw new DomainError(
        'INVALID_NAME',
        'Name must be between 1 and 80 characters',
      );
    }

    return trimmed;
  }

  static assertIcon(icon: string | null): string | null {
    if (icon === null) {
      return null;
    }

    const trimmed = icon.trim();

    if (trimmed.length === 0) {
      return null;
    }

    if (trimmed.length > 64) {
      throw new DomainError('INVALID_ICON', 'Icon must be at most 64 characters');
    }

    return trimmed;
  }

  static assertHref(type: NavNodeType, href: string | null): string | null {
    const trimmed = href === null ? null : href.trim();
    const value = trimmed !== null && trimmed.length > 0 ? trimmed : null;

    if (type === 'module' && value === null) {
      throw new DomainError(
        'HREF_REQUIRED',
        'A module must have an href to navigate to',
      );
    }

    if (value !== null) {
      if (value.length > 240 || !value.startsWith('/')) {
        throw new DomainError(
          'INVALID_HREF',
          'Href must be a relative path starting with / (max 240 characters)',
        );
      }
    }

    return value;
  }

  static assertPosition(position: number): number {
    if (!Number.isInteger(position) || position < 0 || position > 100_000) {
      throw new DomainError(
        'INVALID_POSITION',
        'Position must be an integer between 0 and 100000',
      );
    }

    return position;
  }
}
