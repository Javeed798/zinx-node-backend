import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_tasks' })
export class ProjectTaskRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'parent_id', nullable: true })
  parentId!: string | null;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;

}
