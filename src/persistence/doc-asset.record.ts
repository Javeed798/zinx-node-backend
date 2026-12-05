import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'doc_assets' })
export class DocAssetRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text', name: 'storage_key' })
  storageKey!: string;

  @Column({ type: 'text' })
  mime!: string;

  @Column({ type: 'int' })
  bytes!: number;

  @Column({ type: 'text', name: 'original_name' })
  originalName!: string;

}
