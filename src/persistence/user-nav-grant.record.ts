import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { AccessLevelValue } from '../types/nav.js';

@Entity({ name: 'core_user_nav_grants' })
export class UserNavGrantRecord {
  @PrimaryColumn({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @PrimaryColumn({ type: 'uuid', name: 'nav_node_id' })
  navNodeId!: string;

  @Column({ type: 'int' })
  level!: AccessLevelValue;

  @Column({ type: 'uuid', name: 'granted_by', nullable: true })
  grantedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'granted_at' })
  grantedAt!: Date;
}
