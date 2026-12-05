export type MembershipRole = 'admin' | 'member';

export interface Actor {
  readonly userId: string;
  readonly organizationId: string | null;
  readonly workspaceId: string | null;
  readonly roleIds: string[];
  readonly isSuper: boolean;
  readonly isOrgAdmin: boolean;
  readonly canInvite: boolean;
  readonly sessionId: string;
}
