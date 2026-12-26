import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'scm_zone_operators' })
export class ScmZoneOperatorRecord {
  @PrimaryColumn({ type: 'uuid', name: 'zone_id' })
  zoneId!: string;

  @PrimaryColumn({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at', default: () => 'now()' })
  createdAt!: Date;
}
