import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'core_workspace_products' })
export class WorkspaceProductRecord {
  @PrimaryColumn('uuid', { name: 'workspace_id' })
  workspaceId!: string;

  @PrimaryColumn('text', { name: 'product_key' })
  productKey!: string;

  @Column({ type: 'text' })
  tier!: string;

  @Column({ type: 'timestamptz', name: 'enabled_at' })
  enabledAt!: Date;

  @Column({ type: 'jsonb' })
  limits!: Record<string, unknown>;

}
