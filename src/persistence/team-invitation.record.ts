import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'wrk_team_invitations' })
export class TeamInvitationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'team_id' })
  teamId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  status!: string;

}
