import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'automation_data_rows' })
export class AutomationDataRowRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'table_id' })
  tableId!: string;

  @Column({ type: 'jsonb' })
  data!: Record<string, unknown>;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

}
