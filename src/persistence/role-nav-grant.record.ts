import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { AccessLevelValue } from '../types/nav.js';

@Entity({ name: 'core_role_nav_grants' })
export class RoleNavGrantRecord {
  @PrimaryColumn({ type: 'uuid', name: 'role_id' })
  roleId!: string;

  @PrimaryColumn({ type: 'uuid', name: 'nav_node_id' })
  navNodeId!: string;

  @Column({ type: 'int' })
  level!: AccessLevelValue;

  @Column({ type: 'timestamptz', name: 'granted_at' })
  grantedAt!: Date;
}
