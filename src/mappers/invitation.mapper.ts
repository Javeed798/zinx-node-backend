import { Invitation } from '../entities/invitation.js';
import { InvitationRecord } from '../persistence/invitation.record.js';

export class InvitationMapper {
  toDomain(row: InvitationRecord, workspaceIds: string[]): Invitation {
    return Invitation.rehydrate(
      {
        id: row.id,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        version: row.version,
      },
      {
        email: row.email,
        organizationId: row.organizationId,
        roleId: row.roleId,
        invitedBy: row.invitedBy,
        createdUserId: row.createdUserId,
        tokenHash: row.tokenHash,
        passwordHash: row.passwordHash,
        expiresAt: row.expiresAt,
        acceptedAt: row.acceptedAt,
        revokedAt: row.revokedAt,
        workspaceIds,
      },
    );
  }

  toRow(entity: Invitation): InvitationRecord {
    const row = new InvitationRecord();
    row.id = entity.id;
    row.email = entity.email;
    row.organizationId = entity.organizationId;
    row.roleId = entity.roleId;
    row.invitedBy = entity.invitedBy;
    row.createdUserId = entity.createdUserId;
    row.tokenHash = entity.tokenHash;
    row.passwordHash = entity.passwordHash;
    row.expiresAt = entity.expiresAt;
    row.acceptedAt = entity.acceptedAt;
    row.revokedAt = entity.revokedAt;
    row.version = entity.version;
    row.createdAt = entity.createdAt;
    row.updatedAt = entity.updatedAt;
    row.deletedAt = entity.deletedAt;
    return row;
  }
}
