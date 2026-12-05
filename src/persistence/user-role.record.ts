import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'core_user_roles' })
export class UserRoleRecord {
  @PrimaryColumn({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @PrimaryColumn({ type: 'uuid', name: 'role_id' })
  roleId!: string;

  @Column({ type: 'timestamptz', name: 'granted_at' })
  grantedAt!: Date;
}
