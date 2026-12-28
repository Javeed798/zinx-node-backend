import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'sls_reorder_requests' })
export class SlsReorderRequestRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'company_id' })
  companyId!: string;

  @Column({ type: 'uuid', name: 'order_id' })
  orderId!: string;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @Column({ type: 'text' })
  status!: 'open' | 'accepted' | 'declined';

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
