import { Column, Entity, PrimaryColumn } from 'typeorm';

import { numeric } from './numeric.transformer.js';

export type WarehouseTaskKind = 'putaway' | 'replenish' | 'move' | 'cross_dock';
export type WarehouseTaskStatus = 'open' | 'assigned' | 'in_progress' | 'done' | 'cancelled';
export type WarehouseTaskSource = 'receipt' | 'bin_rule' | 'manual' | 'cross_dock';

@Entity({ name: 'scm_warehouse_tasks' })
export class ScmWarehouseTaskRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  number!: string;

  @Column({ type: 'uuid', name: 'warehouse_id' })
  warehouseId!: string;

  @Column({ type: 'uuid', name: 'zone_id', nullable: true })
  zoneId!: string | null;

  @Column({ type: 'text' })
  kind!: WarehouseTaskKind;

  @Column({ type: 'text' })
  status!: WarehouseTaskStatus;

  @Column({ type: 'int' })
  priority!: number;

  @Column({ type: 'uuid', name: 'item_id' })
  itemId!: string;

  @Column({ type: 'uuid', name: 'batch_id', nullable: true })
  batchId!: string | null;

  @Column({ type: 'uuid', name: 'from_location_id', nullable: true })
  fromLocationId!: string | null;

  @Column({ type: 'uuid', name: 'to_location_id', nullable: true })
  toLocationId!: string | null;

  @Column({ type: 'numeric', transformer: numeric })
  quantity!: number;

  @Column({ type: 'numeric', name: 'done_qty', transformer: numeric })
  doneQty!: number;

  @Column({ type: 'text', name: 'source_type' })
  sourceType!: WarehouseTaskSource;

  @Column({ type: 'uuid', name: 'source_id', nullable: true })
  sourceId!: string | null;

  @Column({ type: 'text', name: 'source_ref', nullable: true })
  sourceRef!: string | null;

  @Column({ type: 'uuid', name: 'assigned_to', nullable: true })
  assignedTo!: string | null;

  @Column({ type: 'timestamptz', name: 'assigned_at', nullable: true })
  assignedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'started_at', nullable: true })
  startedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'completed_at', nullable: true })
  completedAt!: Date | null;

  @Column({ type: 'uuid', name: 'completed_by', nullable: true })
  completedBy!: string | null;

  @Column({ type: 'text', name: 'short_reason', nullable: true })
  shortReason!: string | null;

  @Column({ type: 'timestamptz', name: 'cancelled_at', nullable: true })
  cancelledAt!: Date | null;

  @Column({ type: 'text', name: 'cancel_reason', nullable: true })
  cancelReason!: string | null;

  @Column({ type: 'timestamptz', name: 'due_at', nullable: true })
  dueAt!: Date | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at', default: () => 'now()' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at', default: () => 'now()' })
  updatedAt!: Date;
}
