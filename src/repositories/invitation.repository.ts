import type { EntityManager } from 'typeorm';
import { IsNull } from 'typeorm';

import type { Database } from '../database/database.js';
import type { PageQuery } from '../http/page.js';
import { Invitation } from '../entities/invitation.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { InvitationMapper } from '../mappers/invitation.mapper.js';
import { InvitationRecord } from '../persistence/invitation.record.js';
import { InvitationWorkspaceRecord } from '../persistence/invitation-workspace.record.js';

export class InvitationRepository {
  constructor(
    private readonly database: Database,
    private readonly mapper: InvitationMapper,
  ) {}

  private manager(executor?: EntityManager): EntityManager {
    return executor ?? this.database.manager;
  }

  async findById(id: string, executor?: EntityManager): Promise<Invitation | null> {
    const row = await this.manager(executor).findOne(InvitationRecord, {
      where: { id, deletedAt: IsNull() },
    });

    if (row === null) {
      return null;
    }

    return this.hydrate(row, executor);
  }

  async findByTokenHash(
    tokenHash: string,
    executor?: EntityManager,
  ): Promise<Invitation | null> {
    const row = await this.manager(executor).findOne(InvitationRecord, {
      where: { tokenHash, deletedAt: IsNull() },
    });

    if (row === null) {
      return null;
    }

    return this.hydrate(row, executor);
  }

  async findPendingByEmail(
    organizationId: string,
    email: string,
    executor?: EntityManager,
  ): Promise<Invitation | null> {
    const row = await this.manager(executor)
      .createQueryBuilder(InvitationRecord, 'invite')
      .where('invite.organization_id = :organizationId', { organizationId })
      .andWhere('invite.email = :email', { email })
      .andWhere('invite.accepted_at IS NULL')
      .andWhere('invite.revoked_at IS NULL')
      .andWhere('invite.deleted_at IS NULL')
      .orderBy('invite.created_at', 'DESC')
      .getOne();

    if (row === null) {
      return null;
    }

    return this.hydrate(row, executor);
  }

  async listByOrganization(
    organizationId: string,
    page?: PageQuery,
    executor?: EntityManager,
  ): Promise<{ items: Invitation[]; total: number }> {
    const [rows, total] = await this.manager(executor).findAndCount(InvitationRecord, {
      where: { organizationId, deletedAt: IsNull() },
      order: { createdAt: 'DESC' },
      skip: page?.offset,
      take: page?.pageSize,
    });

    const items: Invitation[] = [];
    for (const row of rows) {
      items.push(await this.hydrate(row, executor));
    }

    return { items, total };
  }

  async save(entity: Invitation, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(InvitationRecord, { where: { id: entity.id } });

    if (existing === null) {
      await manager.insert(InvitationRecord, row);
    } else {
      const result = await manager
        .createQueryBuilder()
        .update(InvitationRecord)
        .set(row)
        .where('id = :id', { id: entity.id })
        .andWhere('version = :version', { version: entity.version - 1 })
        .execute();

      if (result.affected === 0) {
        throw new ConflictError(
          'VERSION_CONFLICT',
          'Invitation was modified by someone else',
          { id: entity.id },
        );
      }

      await manager.delete(InvitationWorkspaceRecord, { invitationId: entity.id });
    }

    if (entity.workspaceIds.length > 0) {
      await manager.insert(
        InvitationWorkspaceRecord,
        entity.workspaceIds.map((workspaceId) => ({
          invitationId: entity.id,
          workspaceId,
        })),
      );
    }
  }

  private async hydrate(
    row: InvitationRecord,
    executor?: EntityManager,
  ): Promise<Invitation> {
    const links = await this.manager(executor).find(InvitationWorkspaceRecord, {
      where: { invitationId: row.id },
    });

    return this.mapper.toDomain(
      row,
      links.map((link) => link.workspaceId),
    );
  }
}
