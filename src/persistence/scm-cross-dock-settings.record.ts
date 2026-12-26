import { Column, Entity, PrimaryColumn } from 'typeorm';

export type CrossDockDemandType = 'sales_order' | 'requisition';

@Entity({ name: 'scm_cross_dock_settings' })
export class ScmCrossDockSettingsRecord {
  @PrimaryColumn('uuid', { name: 'warehouse_id' })
  warehouseId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'boolean', name: 'is_enabled' })
  isEnabled!: boolean;

  @Column({ type: 'uuid', name: 'staging_location_id', nullable: true })
  stagingLocationId!: string | null;

  @Column({ type: 'text', name: 'demand_types', array: true })
  demandTypes!: CrossDockDemandType[];

  @Column({ type: 'int', name: 'horizon_days' })
  horizonDays!: number;

  @Column({ type: 'boolean', name: 'auto_plan' })
  autoPlan!: boolean;

  @Column({ type: 'boolean', name: 'take_over_putaway' })
  takeOverPutaway!: boolean;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at', default: () => 'now()' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at', default: () => 'now()' })
  updatedAt!: Date;
}
