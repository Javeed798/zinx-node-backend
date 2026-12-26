import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'whiteboards' })
export class WhiteboardRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'uuid', name: 'project_id', nullable: true })
  projectId!: string | null;

  @Column({ type: 'jsonb' })
  document!: Record<string, unknown>;

}
