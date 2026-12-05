import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { OrganizationType } from '../types/organization.js';

@Entity({ name: 'core_organizations' })
export class OrganizationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  type!: OrganizationType;

  @Column({ type: 'int', name: 'member_count' })
  memberCount!: number;

  @Column({ type: 'uuid', name: 'owner_user_id' })
  ownerUserId!: string;

  @Column({ type: 'text' })
  timezone!: string;

  @Column({ type: 'int' })
  version!: number;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}
