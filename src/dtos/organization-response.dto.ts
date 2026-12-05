import type { Organization } from '../entities/organization.js';
import type { OnboardingStep } from '../types/organization.js';

export class OrganizationResponseDto {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly memberCount: number;
  readonly ownerUserId: string;
  readonly timezone: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;

  constructor(organization: Organization) {
    this.id = organization.id;
    this.name = organization.name;
    this.type = organization.type;
    this.memberCount = organization.memberCount;
    this.ownerUserId = organization.ownerUserId;
    this.timezone = organization.timezone;
    this.version = organization.version;
    this.createdAt = organization.createdAt.toISOString();
    this.updatedAt = organization.updatedAt.toISOString();
  }
}

export class OrganizationCreatedResponseDto {
  readonly organization: OrganizationResponseDto;
  readonly onboarding: OnboardingStep;

  constructor(organization: Organization) {
    this.organization = new OrganizationResponseDto(organization);
    this.onboarding = 'workspace';
  }
}
