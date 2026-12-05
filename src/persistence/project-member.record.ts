import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_members' })
export class ProjectMemberRecord {
  @PrimaryColumn('uuid', { name: 'project_id' })
  projectId!: string;

  @PrimaryColumn('uuid', { name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  role!: string;

}
