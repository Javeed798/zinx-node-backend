import { jwtVerify, SignJWT } from 'jose';

import type { AppConfig } from '../config/app-config.js';
import { AppError } from '../errors/app-error.js';
import { AuthenticationError } from '../errors/authentication-error.js';
import type {
  AccessTokenClaims,
  TokenSigner,
} from '../ports/token-signer.port.js';

export class JwtAccessToken implements TokenSigner {
  private readonly secret: Uint8Array;

  constructor(private readonly config: AppConfig) {
    this.secret = new TextEncoder().encode(config.jwtAccessSecret);
  }

  async sign(claims: AccessTokenClaims): Promise<string> {
    try {
      return await new SignJWT({
        organizationId: claims.organizationId,
        workspaceId: claims.workspaceId,
        roleIds: claims.roleIds,
        isSuper: claims.isSuper,
        isOrgAdmin: claims.isOrgAdmin,
        canInvite: claims.canInvite,
        sessionId: claims.sessionId,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(claims.userId)
        .setIssuedAt()
        .setExpirationTime(`${this.config.jwtAccessTtlSeconds}s`)
        .sign(this.secret);
    } catch (error) {
      throw new AppError(
        'TOKEN_SIGN_FAILED',
        error instanceof Error ? error.message : 'Failed to sign access token',
        500,
      );
    }
  }

  async verify(token: string): Promise<AccessTokenClaims> {
    try {
      const { payload } = await jwtVerify(token, this.secret, {
        algorithms: ['HS256'],
      });

      const userId = payload.sub;
      const organizationId = payload.organizationId;
      const workspaceId = payload.workspaceId;
      const rawRoleIds = payload.roleIds;
      const isSuper = payload.isSuper;
      const isOrgAdmin = payload.isOrgAdmin;
      const canInvite = payload.canInvite;
      const sessionId = payload.sessionId;

      if (typeof userId !== 'string' || typeof sessionId !== 'string') {
        throw new AuthenticationError('UNAUTHENTICATED', 'Invalid access token');
      }

      if (
        organizationId !== undefined &&
        organizationId !== null &&
        typeof organizationId !== 'string'
      ) {
        throw new AuthenticationError('UNAUTHENTICATED', 'Invalid access token');
      }

      if (
        workspaceId !== undefined &&
        workspaceId !== null &&
        typeof workspaceId !== 'string'
      ) {
        throw new AuthenticationError('UNAUTHENTICATED', 'Invalid access token');
      }

      const roleIds = Array.isArray(rawRoleIds)
        ? rawRoleIds.filter((value): value is string => typeof value === 'string')
        : [];

      return {
        userId,
        organizationId: organizationId ?? null,
        workspaceId: workspaceId ?? null,
        roleIds,
        isSuper: isSuper === true,
        isOrgAdmin: isOrgAdmin === true,
        canInvite: canInvite === true,
        sessionId,
      };
    } catch (error) {
      if (error instanceof AuthenticationError) {
        throw error;
      }

      throw new AuthenticationError('UNAUTHENTICATED', 'Invalid access token');
    }
  }
}
