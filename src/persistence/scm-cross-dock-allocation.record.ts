import { Column, Entity, PrimaryColumn } from 'typeorm';

import { numeric } from './numeric.transformer.js';
import type { CrossDockDemandType } from './scm-cross-dock-settings.record.js';

export type CrossDockAllocationStatus = 'planned' | 'served' | 'partial' | 'unserved' | 'cancelled';

@Entity({ name: 'scm_cross_dock_allocations' })
export class ScmCrossDockAllocationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'task_id' })
  taskId!: string;

  @Column({ type: 'int' })
  seq!: number;

  @Column({ type: 'text', name: 'demand_type' })
  demandType!: CrossDockDemandType;

  @Column({ type: 'uuid', name: 'demand_id' })
  demandId!: string;

  @Column({ type: 'uuid', name: 'demand_line_id' })
  demandLineId!: string;

  @Column({ type: 'text', name: 'demand_ref' })
  demandRef!: string;

  @Column({ type: 'uuid', name: 'item_id' })
  itemId!: string;

  @Column({ type: 'numeric', name: 'planned_qty', transformer: numeric })
  plannedQty!: number;

  @Column({ type: 'numeric', name: 'served_qty', transformer: numeric })
  servedQty!: number;

  @Column({ type: 'text' })
  status!: CrossDockAllocationStatus;

  @Column({ type: 'date', name: 'due_date', nullable: true })
  dueDate!: string | null;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @Column({ type: 'timestamptz', name: 'served_at', nullable: true })
  servedAt!: Date | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at', default: () => 'now()' })
  createdAt!: Date;
}
