import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_task_checks' })
export class ProjectTaskCheckRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'task_id' })
  taskId!: string;

  @Column({ type: 'text' })
  label!: string;

  @Column({ type: 'boolean' })
  done!: boolean;

  @Column({ type: 'int' })
  position!: number;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

}
