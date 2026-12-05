import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'wrk_team_members' })
export class TeamMemberRecord {
  @PrimaryColumn('uuid', { name: 'team_id' })
  teamId!: string;

  @PrimaryColumn('uuid', { name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  role!: string;

}
