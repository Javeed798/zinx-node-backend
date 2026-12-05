import type { Invitation } from '../entities/invitation.js';
import type { Organization } from '../entities/organization.js';
import type { Role } from '../entities/role.js';
import type { Workspace } from '../entities/workspace.js';

export class InvitationResponseDto {
  readonly id: string;
  readonly email: string;
  readonly organizationId: string;
  readonly roleId: string;
  readonly roleName: string;
  readonly workspaceIds: string[];
  readonly workspaceNames: string[];
  readonly invitedBy: string;
  readonly expiresAt: string;
  readonly acceptedAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;

  constructor(input: {
    invitation: Invitation;
    role: Role | null;
    workspaces: Workspace[];
  }) {
    this.id = input.invitation.id;
    this.email = input.invitation.email;
    this.organizationId = input.invitation.organizationId;
    this.roleId = input.invitation.roleId;
    this.roleName = input.role?.name ?? 'Role';
    this.workspaceIds = input.invitation.workspaceIds;
    this.workspaceNames = input.workspaces.map((item) => item.name);
    this.invitedBy = input.invitation.invitedBy;
    this.expiresAt = input.invitation.expiresAt.toISOString();
    this.acceptedAt = input.invitation.acceptedAt?.toISOString() ?? null;
    this.revokedAt = input.invitation.revokedAt?.toISOString() ?? null;
    this.createdAt = input.invitation.createdAt.toISOString();
  }
}

export class InvitationPreviewDto {
  readonly email: string;
  readonly organizationName: string;
  readonly organizationType: string;
  readonly roleName: string;
  readonly workspaceNames: string[];
  readonly expiresAt: string;
  readonly accepted: boolean;

  constructor(input: {
    invitation: Invitation;
    organization: Organization;
    role: Role | null;
    workspaces: Workspace[];
  }) {
    this.email = input.invitation.email;
    this.organizationName = input.organization.name;
    this.organizationType = input.organization.type;
    this.roleName = input.role?.name ?? 'Role';
    this.workspaceNames = input.workspaces.map((item) => item.name);
    this.expiresAt = input.invitation.expiresAt.toISOString();
    this.accepted = input.invitation.acceptedAt !== null;
  }
}
