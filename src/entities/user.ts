import { randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { DomainError } from '../errors/domain-error.js';
import { BaseAggregateRoot } from './base-aggregate-root.js';
import type { BaseEntityProps } from './base-entity.js';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^\+?[0-9]{7,16}$/;
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export class User extends BaseAggregateRoot<string> {
  private constructor(
    props: BaseEntityProps<string>,
    private _email: string,
    private _passwordHash: string,
    private _firstName: string,
    private _lastName: string,
    private _phone: string | null,
    private _emailVerifiedAt: Date | null,
    private _failedLoginCount: number,
    private _lockedUntil: Date | null,
    private _lastLoginAt: Date | null,
    private _passwordChangedAt: Date,
    private _timezone: string,
    private _locale: string,
    private _organizationId: string | null,
    private _lastWorkspaceId: string | null,
    private _isPlatformOwner: boolean,
    private _mustChangePassword: boolean,
    private _loginEnabled: boolean,
  ) {
    super(props);
  }

  get email(): string {
    return this._email;
  }

  get passwordHash(): string {
    return this._passwordHash;
  }

  get firstName(): string {
    return this._firstName;
  }

  get lastName(): string {
    return this._lastName;
  }

  get phone(): string | null {
    return this._phone;
  }

  get emailVerifiedAt(): Date | null {
    return this._emailVerifiedAt;
  }

  get isEmailVerified(): boolean {
    return this._emailVerifiedAt !== null;
  }

  get failedLoginCount(): number {
    return this._failedLoginCount;
  }

  get lockedUntil(): Date | null {
    return this._lockedUntil;
  }

  get lastLoginAt(): Date | null {
    return this._lastLoginAt;
  }

  get passwordChangedAt(): Date {
    return this._passwordChangedAt;
  }

  get timezone(): string {
    return this._timezone;
  }

  get locale(): string {
    return this._locale;
  }

  get organizationId(): string | null {
    return this._organizationId;
  }

  get lastWorkspaceId(): string | null {
    return this._lastWorkspaceId;
  }

  get isPlatformOwner(): boolean {
    return this._isPlatformOwner;
  }

  get mustChangePassword(): boolean {
    return this._mustChangePassword;
  }

  get loginEnabled(): boolean {
    return this._loginEnabled;
  }

  static register(
    input: {
      email: string;
      passwordHash: string;
      firstName: string;
      lastName: string;
      phone?: string;
      timezone?: string;
      locale?: string;
    },
    clock: Clock,
  ): User {
    const now = clock.now();
    const user = new User(
      {
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      },
      User.assertEmail(input.email),
      input.passwordHash,
      User.assertName(input.firstName, 'firstName'),
      User.assertName(input.lastName, 'lastName'),
      User.assertPhone(input.phone),
      null,
      0,
      null,
      null,
      now,
      User.assertTimezone(input.timezone ?? 'UTC'),
      User.assertLocale(input.locale ?? 'en'),
      null,
      null,
      false,
      false,
      true,
    );

    user.raise({
      eventId: randomUUID(),
      eventType: 'core.user.registered',
      occurredAt: now,
    });
    return user;
  }

  static rehydrate(
    props: BaseEntityProps<string>,
    fields: {
      email: string;
      passwordHash: string;
      firstName: string;
      lastName: string;
      phone: string | null;
      emailVerifiedAt: Date | null;
      failedLoginCount: number;
      lockedUntil: Date | null;
      lastLoginAt: Date | null;
      passwordChangedAt: Date;
      timezone: string;
      locale: string;
      organizationId: string | null;
      lastWorkspaceId: string | null;
      isPlatformOwner: boolean;
      mustChangePassword: boolean;
      loginEnabled: boolean;
    },
  ): User {
    return new User(
      props,
      fields.email,
      fields.passwordHash,
      fields.firstName,
      fields.lastName,
      fields.phone,
      fields.emailVerifiedAt,
      fields.failedLoginCount,
      fields.lockedUntil,
      fields.lastLoginAt,
      fields.passwordChangedAt,
      fields.timezone,
      fields.locale,
      fields.organizationId,
      fields.lastWorkspaceId,
      fields.isPlatformOwner,
      fields.mustChangePassword,
      fields.loginEnabled,
    );
  }

  static invite(
    input: {
      email: string;
      passwordHash: string;
      firstName: string;
      lastName: string;
    },
    clock: Clock,
  ): User {
    const user = User.register(input, clock);
    user._emailVerifiedAt = clock.now();
    user._mustChangePassword = true;
    return user;
  }

  /** HR-created employee login: verified email, temp password, sign-in blocked until onboarding completes. */
  static provisionEmployee(
    input: {
      email: string;
      passwordHash: string;
      firstName: string;
      lastName: string;
    },
    clock: Clock,
  ): User {
    const user = User.register(input, clock);
    user._emailVerifiedAt = clock.now();
    user._mustChangePassword = true;
    user._loginEnabled = false;
    return user;
  }

  enableLogin(clock: Clock): void {
    if (this._loginEnabled) return;
    const now = clock.now();
    this._loginEnabled = true;
    this._mustChangePassword = true;
    this.touch(now);
  }

  markPlatformOwner(clock: Clock): void {
    if (this._isPlatformOwner) {
      return;
    }

    this._isPlatformOwner = true;
    this.touch(clock.now());
  }

  setLastWorkspaceId(workspaceId: string | null, clock: Clock): void {
    if (this._lastWorkspaceId === workspaceId) {
      return;
    }

    this._lastWorkspaceId = workspaceId;
    this.touch(clock.now());
  }

  attachOrganization(organizationId: string, clock: Clock): void {
    if (this._organizationId !== null) {
      throw new DomainError(
        'ORGANIZATION_ALREADY_SET',
        'A user can belong to only one organization',
        { id: this.id },
      );
    }

    const now = clock.now();
    this._organizationId = organizationId;
    this.touch(now);
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.user.organization_attached',
      occurredAt: now,
    });
  }

  assertCanLogin(now: Date): void {
    if (this.isDeleted) {
      throw new AuthenticationError('INVALID_CREDENTIALS', 'Invalid email or password');
    }

    if (this._lockedUntil !== null && this._lockedUntil > now) {
      throw new AuthenticationError(
        'ACCOUNT_LOCKED',
        'Account is locked. Try again later',
        { lockedUntil: this._lockedUntil.toISOString() },
      );
    }

    if (!this.isEmailVerified) {
      throw new AuthorizationError(
        'EMAIL_NOT_VERIFIED',
        'Verify your email before signing in',
      );
    }

    if (!this._loginEnabled) {
      throw new AuthorizationError(
        'ACCOUNT_INACTIVE',
        'Your account is not active yet. Complete onboarding with HR first.',
      );
    }
  }

  markEmailVerified(clock: Clock): void {
    if (this.isEmailVerified) {
      throw new DomainError('ALREADY_VERIFIED', 'Email is already verified', {
        id: this.id,
      });
    }

    const now = clock.now();
    this._emailVerifiedAt = now;
    this.touch(now);
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.user.email_verified',
      occurredAt: now,
    });
  }

  recordFailedLogin(clock: Clock, maxFailed: number, lockSeconds: number): void {
    const now = clock.now();
    this._failedLoginCount += 1;

    if (this._failedLoginCount >= maxFailed) {
      this._lockedUntil = new Date(now.getTime() + lockSeconds * 1000);
      this._failedLoginCount = 0;
    }

    this.touch(now);
  }

  recordSuccessfulLogin(clock: Clock): void {
    const now = clock.now();
    this._failedLoginCount = 0;
    this._lockedUntil = null;
    this._lastLoginAt = now;
    this.touch(now);
  }

  replacePasswordHash(passwordHash: string, clock: Clock): void {
    const now = clock.now();
    this._passwordHash = passwordHash;
    this._passwordChangedAt = now;
    this._mustChangePassword = false;
    this._failedLoginCount = 0;
    this._lockedUntil = null;
    this.touch(now);
    this.raise({
      eventId: randomUUID(),
      eventType: 'core.user.password_changed',
      occurredAt: now,
    });
  }

  applyProfile(
    input: {
      firstName?: string;
      lastName?: string;
      phone?: string | null;
      timezone?: string;
      locale?: string;
    },
    clock: Clock,
  ): void {
    let changed = false;
    const now = clock.now();

    if (input.firstName !== undefined) {
      const clean = User.assertName(input.firstName, 'firstName');
      if (clean !== this._firstName) {
        this._firstName = clean;
        changed = true;
      }
    }

    if (input.lastName !== undefined) {
      const clean = User.assertName(input.lastName, 'lastName');
      if (clean !== this._lastName) {
        this._lastName = clean;
        changed = true;
      }
    }

    if (input.phone !== undefined) {
      const clean = User.assertPhone(input.phone ?? undefined);
      if (clean !== this._phone) {
        this._phone = clean;
        changed = true;
      }
    }

    if (input.timezone !== undefined) {
      const clean = User.assertTimezone(input.timezone);
      if (clean !== this._timezone) {
        this._timezone = clean;
        changed = true;
      }
    }

    if (input.locale !== undefined) {
      const clean = User.assertLocale(input.locale);
      if (clean !== this._locale) {
        this._locale = clean;
        changed = true;
      }
    }

    if (changed) {
      this.touch(now);
    }
  }

  static assertEmail(email: string): string {
    const normalised = email.trim().toLowerCase();

    if (!EMAIL_PATTERN.test(normalised) || normalised.length > 254) {
      throw new DomainError('INVALID_EMAIL', 'Email is not valid', { email });
    }

    return normalised;
  }

  static assertPassword(password: string): string {
    if (password.length < 10 || password.length > 128) {
      throw new DomainError(
        'INVALID_PASSWORD',
        'Password must be between 10 and 128 characters',
      );
    }

    if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
      throw new DomainError(
        'INVALID_PASSWORD',
        'Password must include upper case, lower case, and a number',
      );
    }

    return password;
  }

  static assertName(name: string, field: string): string {
    const trimmed = name.trim();

    if (trimmed.length < 1 || trimmed.length > 80) {
      throw new DomainError(
        'INVALID_NAME',
        'Name must be between 1 and 80 characters',
        { field },
      );
    }

    return trimmed;
  }

  static assertPhone(phone: string | undefined): string | null {
    if (phone === undefined || phone.trim().length === 0) {
      return null;
    }

    const trimmed = phone.trim();

    if (!PHONE_PATTERN.test(trimmed)) {
      throw new DomainError(
        'INVALID_PHONE',
        'Phone must be digits, optionally starting with +',
      );
    }

    return trimmed;
  }

  static assertTimezone(timezone: string): string {
    const trimmed = timezone.trim();

    try {
      Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    } catch {
      throw new DomainError('INVALID_TIMEZONE', 'Timezone must be a valid IANA name', {
        timezone,
      });
    }

    return trimmed;
  }

  static assertLocale(locale: string): string {
    const trimmed = locale.trim();

    if (!LOCALE_PATTERN.test(trimmed)) {
      throw new DomainError('INVALID_LOCALE', 'Locale must look like en or en-IN', {
        locale,
      });
    }

    return trimmed;
  }
}
