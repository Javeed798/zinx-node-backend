import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'doc_folders' })
export class DocFolderRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;

}
