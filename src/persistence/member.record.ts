import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { MembershipRole } from '../types/actor.js';
import type { SeatType } from '../types/nav.js';

@Entity({ name: 'core_members' })
export class MemberRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  role!: MembershipRole;

  @Column({ type: 'text', name: 'seat_type' })
  seatType!: SeatType;

  @Column({ type: 'int' })
  version!: number;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}
