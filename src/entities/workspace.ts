import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { DomainError } from '../errors/domain-error.js';
import { BaseAggregateRoot } from './base-aggregate-root.js';
import type { BaseEntityProps } from './base-entity.js';

export type WorkspacePreferences = {
  inviteMembers: boolean;
  guestAccess: boolean;
  welcomeTips: boolean;
  discoverable: boolean;
  emailNotifications: boolean;
  autosaveDocs: boolean;
};

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function defaultPreferences(): WorkspacePreferences {
  return {
    inviteMembers: false,
    guestAccess: false,
    welcomeTips: true,
    discoverable: false,
    emailNotifications: true,
    autosaveDocs: true,
  };
}
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export class Workspace extends BaseAggregateRoot<string> {
  private constructor(
    props: BaseEntityProps<string>,
    private readonly _organizationId: string | null,
    private _name: string,
    private _slug: string,
    private _isDefault: boolean,
    private _timezone: string,
    private _locale: string,
    private _description: string | null,
    private _industry: string | null,
    private _companySize: string | null,
    private _preferences: WorkspacePreferences,
  ) {
    super(props);
  }

  get organizationId(): string | null {
    return this._organizationId;
  }

  get name(): string {
    return this._name;
  }

  get slug(): string {
    return this._slug;
  }

  get isDefault(): boolean {
    return this._isDefault;
  }

  get timezone(): string {
    return this._timezone;
  }

  get locale(): string {
    return this._locale;
  }

  get description(): string | null {
    return this._description;
  }

  get industry(): string | null {
    return this._industry;
  }

  get companySize(): string | null {
    return this._companySize;
  }

  get preferences(): WorkspacePreferences {
    return { ...this._preferences };
  }

  static create(
    input: {
      organizationId: string;
      name: string;
      slug: string;
      timezone?: string;
      locale?: string;
    },
    clock: Clock,
  ): Workspace {
    const now = clock.now();
    const workspace = new Workspace(
      {
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      },
      input.organizationId,
      Workspace.assertName(input.name),
      Workspace.assertSlug(input.slug),
      false,
      Workspace.assertTimezone(input.timezone ?? 'UTC'),
      Workspace.assertLocale(input.locale ?? 'en'),
      null,
      null,
      null,
      defaultPreferences(),
    );

    workspace.raise({
      eventId: randomUUID(),
      eventType: 'core.workspace.created',
      occurredAt: now,
    });
    return workspace;
  }

  static rehydrate(
    props: BaseEntityProps<string>,
    fields: {
      organizationId: string | null;
      name: string;
      slug: string;
      isDefault: boolean;
      timezone: string;
      locale: string;
      description: string | null;
      industry: string | null;
      companySize: string | null;
      preferences: WorkspacePreferences;
    },
  ): Workspace {
    return new Workspace(
      props,
      fields.organizationId,
      fields.name,
      fields.slug,
      fields.isDefault,
      fields.timezone,
      fields.locale,
      fields.description,
      fields.industry,
      fields.companySize,
      fields.preferences,
    );
  }

  applyDetails(
    input: {
      name?: string;
      slug?: string;
      timezone?: string;
      locale?: string;
      description?: string | null;
      industry?: string | null;
      companySize?: string | null;
      preferences?: Partial<WorkspacePreferences>;
    },
    clock: Clock,
  ): void {
    this.assertAlive();
    let changed = false;
    const now = clock.now();

    if (input.name !== undefined) {
      const clean = Workspace.assertName(input.name);
      if (clean !== this._name) {
        this._name = clean;
        changed = true;
      }
    }

    if (input.slug !== undefined) {
      const clean = Workspace.assertSlug(input.slug);
      if (clean !== this._slug) {
        this._slug = clean;
        changed = true;
      }
    }

    if (input.timezone !== undefined) {
      const clean = Workspace.assertTimezone(input.timezone);
      if (clean !== this._timezone) {
        this._timezone = clean;
        changed = true;
      }
    }

    if (input.locale !== undefined) {
      const clean = Workspace.assertLocale(input.locale);
      if (clean !== this._locale) {
        this._locale = clean;
        changed = true;
      }
    }

    if (input.description !== undefined) {
      const clean = blank(input.description, 500);
      if (clean !== this._description) {
        this._description = clean;
        changed = true;
      }
    }

    if (input.industry !== undefined) {
      const clean = blank(input.industry, 80);
      if (clean !== this._industry) {
        this._industry = clean;
        changed = true;
      }
    }

    if (input.companySize !== undefined) {
      const clean = blank(input.companySize, 40);
      if (clean !== this._companySize) {
        this._companySize = clean;
        changed = true;
      }
    }

    if (input.preferences !== undefined) {
      const next = { ...this._preferences, ...input.preferences };
      if (JSON.stringify(next) !== JSON.stringify(this._preferences)) {
        this._preferences = next;
        changed = true;
      }
    }

    if (changed) {
      this.touch(now);
    }
  }

  archive(clock: Clock, livingCount: number): void {
    if (livingCount <= 1) {
      throw new DomainError(
        'LAST_WORKSPACE',
        'The organization must keep at least one workspace',
      );
    }

    this.markDeleted(clock.now());
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.workspace.deleted',
      occurredAt: clock.now(),
    });
  }

  restore(clock: Clock): void {
    this.markRestored(clock.now());
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.workspace.restored',
      occurredAt: clock.now(),
    });
  }

  private assertAlive(): void {
    if (this.isDeleted) {
      throw new DomainError('WORKSPACE_DELETED', 'Workspace has been deleted', {
        id: this.id,
      });
    }
  }

  static assertName(name: string): string {
    const trimmed = name.trim();

    if (trimmed.length < 2 || trimmed.length > 80) {
      throw new DomainError(
        'INVALID_NAME',
        'Workspace name must be between 2 and 80 characters',
      );
    }

    return trimmed;
  }

  static assertSlug(slug: string): string {
    const normalised = slug.trim().toLowerCase();

    if (
      normalised.length < 3 ||
      normalised.length > 50 ||
      !SLUG_PATTERN.test(normalised)
    ) {
      throw new DomainError(
        'INVALID_SLUG',
        'Slug must be 3–50 characters of lowercase letters, numbers, and hyphens',
      );
    }

    return normalised;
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

  static assertLocale(locale: string): string {
    const trimmed = locale.trim();

    if (!LOCALE_PATTERN.test(trimmed)) {
      throw new DomainError('INVALID_LOCALE', 'Locale must look like en or en-IN');
    }

    return trimmed;
  }
}

function blank(value: string | null, max: number): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new DomainError('INVALID_NAME', `Must be ${max} characters or fewer`);
  }
  return trimmed;
}

export function readPreferences(value: unknown): WorkspacePreferences {
  const base = defaultPreferences();
  if (value === null || typeof value !== 'object') return base;
  const row = value as Partial<WorkspacePreferences>;
  return {
    inviteMembers: row.inviteMembers === true,
    guestAccess: row.guestAccess === true,
    welcomeTips: row.welcomeTips !== false,
    discoverable: row.discoverable === true,
    emailNotifications: row.emailNotifications !== false,
    autosaveDocs: row.autosaveDocs !== false,
  };
}
