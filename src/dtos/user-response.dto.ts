import type { Organization } from '../entities/organization.js';
import type { User } from '../entities/user.js';
import type { Workspace } from '../entities/workspace.js';
import type { OnboardingStep } from '../types/organization.js';
import { OrganizationResponseDto } from './organization-response.dto.js';
import { WorkspaceResponseDto } from './workspace-response.dto.js';

export class UserResponseDto {
  readonly id: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly phone: string | null;
  readonly emailVerified: boolean;
  readonly organizationId: string | null;
  readonly mustChangePassword: boolean;
  readonly timezone: string;
  readonly locale: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;

  constructor(user: User) {
    this.id = user.id;
    this.email = user.email;
    this.firstName = user.firstName;
    this.lastName = user.lastName;
    this.phone = user.phone;
    this.emailVerified = user.isEmailVerified;
    this.organizationId = user.organizationId;
    this.mustChangePassword = user.mustChangePassword;
    this.timezone = user.timezone;
    this.locale = user.locale;
    this.version = user.version;
    this.createdAt = user.createdAt.toISOString();
    this.updatedAt = user.updatedAt.toISOString();
  }
}

export class SignupResponseDto {
  readonly user: UserResponseDto;
  readonly verificationRequired: true;
  readonly onboarding: 'verify_email';

  constructor(user: User) {
    this.user = new UserResponseDto(user);
    this.verificationRequired = true;
    this.onboarding = 'verify_email';
  }
}

export class AuthSessionResponseDto {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly tokenType: 'Bearer';
  readonly user: UserResponseDto;
  readonly organization: OrganizationResponseDto | null;
  readonly workspace: WorkspaceResponseDto | null;
  readonly onboarding: OnboardingStep;
  readonly roleIds: string[];
  readonly isSuper: boolean;
  readonly isOrgAdmin: boolean;
  readonly canInvite: boolean;
  readonly mustChangePassword: boolean;

  constructor(input: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    user: User;
    organization: Organization | null;
    workspace: Workspace | null;
    onboarding: OnboardingStep;
    roleIds: string[];
    isSuper: boolean;
    isOrgAdmin: boolean;
    canInvite: boolean;
  }) {
    this.accessToken = input.accessToken;
    this.refreshToken = input.refreshToken;
    this.expiresIn = input.expiresIn;
    this.tokenType = 'Bearer';
    this.user = new UserResponseDto(input.user);
    this.organization =
      input.organization === null
        ? null
        : new OrganizationResponseDto(input.organization);
    this.workspace =
      input.workspace === null ? null : new WorkspaceResponseDto(input.workspace);
    this.onboarding = input.onboarding;
    this.roleIds = input.roleIds;
    this.isSuper = input.isSuper;
    this.isOrgAdmin = input.isOrgAdmin;
    this.canInvite = input.canInvite;
    this.mustChangePassword = input.user.mustChangePassword;
  }
}

export class MeResponseDto {
  readonly user: UserResponseDto;
  readonly organization: OrganizationResponseDto | null;
  readonly workspace: WorkspaceResponseDto | null;
  readonly onboarding: OnboardingStep;
  readonly roleIds: string[];
  readonly isSuper: boolean;
  readonly isOrgAdmin: boolean;
  readonly canInvite: boolean;
  readonly mustChangePassword: boolean;

  constructor(input: {
    user: User;
    organization: Organization | null;
    workspace: Workspace | null;
    onboarding: OnboardingStep;
    roleIds: string[];
    isSuper: boolean;
    isOrgAdmin: boolean;
    canInvite: boolean;
  }) {
    this.user = new UserResponseDto(input.user);
    this.organization =
      input.organization === null
        ? null
        : new OrganizationResponseDto(input.organization);
    this.workspace =
      input.workspace === null ? null : new WorkspaceResponseDto(input.workspace);
    this.onboarding = input.onboarding;
    this.roleIds = input.roleIds;
    this.isSuper = input.isSuper;
    this.isOrgAdmin = input.isOrgAdmin;
    this.canInvite = input.canInvite;
    this.mustChangePassword = input.user.mustChangePassword;
  }
}

export class SessionResponseDto {
  readonly id: string;
  readonly userAgent: string | null;
  readonly ip: string | null;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;

  constructor(session: {
    id: string;
    userAgent: string | null;
    ip: string | null;
    createdAt: Date;
    lastSeenAt: Date;
    expiresAt: Date;
  }) {
    this.id = session.id;
    this.userAgent = session.userAgent;
    this.ip = session.ip;
    this.createdAt = session.createdAt.toISOString();
    this.lastSeenAt = session.lastSeenAt.toISOString();
    this.expiresAt = session.expiresAt.toISOString();
  }
}
