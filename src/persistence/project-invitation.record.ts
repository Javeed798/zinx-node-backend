import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'prj_invitations' })
export class ProjectInvitationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  status!: string;

}
