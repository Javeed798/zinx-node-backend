import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_notifications' })
export class ProjectNotificationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

}
