export interface AccessTokenClaims {
  readonly userId: string;
  readonly organizationId: string | null;
  readonly workspaceId: string | null;
  readonly roleIds: string[];
  readonly isSuper: boolean;
  readonly isOrgAdmin: boolean;
  readonly canInvite: boolean;
  readonly sessionId: string;
}

export interface TokenSigner {
  sign(claims: AccessTokenClaims): Promise<string>;
  verify(token: string): Promise<AccessTokenClaims>;
}
