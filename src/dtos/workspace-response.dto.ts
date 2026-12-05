import type { Member } from '../entities/member.js';
import type { Workspace } from '../entities/workspace.js';
import type { MemberSeat } from '../repositories/member.repository.js';

export class WorkspaceResponseDto {
  readonly id: string;
  readonly organizationId: string | null;
  readonly name: string;
  readonly slug: string;
  readonly isDefault: boolean;
  readonly timezone: string;
  readonly locale: string;
  readonly description: string | null;
  readonly industry: string | null;
  readonly companySize: string | null;
  readonly preferences: Workspace['preferences'];
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;

  constructor(workspace: Workspace) {
    this.id = workspace.id;
    this.organizationId = workspace.organizationId;
    this.name = workspace.name;
    this.slug = workspace.slug;
    this.isDefault = workspace.isDefault;
    this.timezone = workspace.timezone;
    this.locale = workspace.locale;
    this.description = workspace.description;
    this.industry = workspace.industry;
    this.companySize = workspace.companySize;
    this.preferences = workspace.preferences;
    this.version = workspace.version;
    this.createdAt = workspace.createdAt.toISOString();
    this.updatedAt = workspace.updatedAt.toISOString();
    this.deletedAt = workspace.deletedAt?.toISOString() ?? null;
  }
}

export class MemberResponseDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly name: string;
  readonly role: 'admin' | 'member';
  readonly seatType: string;
  readonly createdAt: string;

  constructor(seat: MemberSeat | Member) {
    if ('member' in seat) {
      this.id = seat.member.id;
      this.workspaceId = seat.member.workspaceId;
      this.userId = seat.member.userId;
      this.firstName = seat.firstName;
      this.lastName = seat.lastName;
      this.email = seat.email;
      this.name = `${seat.firstName} ${seat.lastName}`.trim();
      this.role = seat.member.role;
      this.seatType = seat.member.seatType;
      this.createdAt = seat.member.createdAt.toISOString();
      return;
    }

    this.id = seat.id;
    this.workspaceId = seat.workspaceId;
    this.userId = seat.userId;
    this.firstName = '';
    this.lastName = '';
    this.email = '';
    this.name = seat.userId;
    this.role = seat.role;
    this.seatType = seat.seatType;
    this.createdAt = seat.createdAt.toISOString();
  }
}
