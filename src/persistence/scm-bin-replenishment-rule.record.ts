import { Column, Entity, PrimaryColumn } from 'typeorm';

import { numeric } from './numeric.transformer.js';

@Entity({ name: 'scm_bin_replenishment_rules' })
export class ScmBinReplenishmentRuleRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'warehouse_id' })
  warehouseId!: string;

  @Column({ type: 'uuid', name: 'item_id' })
  itemId!: string;

  @Column({ type: 'uuid', name: 'location_id' })
  locationId!: string;

  @Column({ type: 'numeric', name: 'min_qty', transformer: numeric })
  minQty!: number;

  @Column({ type: 'numeric', name: 'max_qty', transformer: numeric })
  maxQty!: number;

  @Column({ type: 'int' })
  priority!: number;

  @Column({ type: 'boolean', name: 'is_active' })
  isActive!: boolean;

  @Column({ type: 'timestamptz', name: 'last_triggered_at', nullable: true })
  lastTriggeredAt!: Date | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at', default: () => 'now()' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at', default: () => 'now()' })
  updatedAt!: Date;
}
