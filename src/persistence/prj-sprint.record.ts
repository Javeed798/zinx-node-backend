import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_sprints' })
export class PrjSprintRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  status!: 'planned' | 'active' | 'completed';

  @Column({ type: 'date', name: 'start_on', nullable: true })
  startOn!: string | null;

  @Column({ type: 'date', name: 'end_on', nullable: true })
  endOn!: string | null;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}
