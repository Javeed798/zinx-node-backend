import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'crm_import_jobs' })
export class CrmImportJobRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  entity!: string;

  @Column({ type: 'text', name: 'file_name', nullable: true })
  fileName!: string | null;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'int', name: 'total_rows' })
  totalRows!: number;

  @Column({ type: 'int', name: 'success_rows' })
  successRows!: number;

  @Column({ type: 'int', name: 'error_rows' })
  errorRows!: number;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

}
