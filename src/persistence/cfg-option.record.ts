import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'cfg_options' })
export class CfgOptionRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id', nullable: true })
  organizationId!: string | null;

  @Column({ type: 'text' })
  kind!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  code!: string;

  @Column({ type: 'text', nullable: true })
  color!: string | null;

  @Column({ type: 'text', nullable: true })
  symbol!: string | null;

  @Column({ type: 'int' })
  position!: number;

  @Column({ type: 'boolean', name: 'is_locked' })
  isLocked!: boolean;

  @Column({ type: 'text', name: 'lifecycle_status' })
  lifecycleStatus!: string;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;

}
