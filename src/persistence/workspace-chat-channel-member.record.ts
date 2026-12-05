import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'workspace_chat_channel_members' })
export class WorkspaceChatChannelMemberRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'channel_id' })
  channelId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  role!: string;

  @Column({ type: 'boolean' })
  muted!: boolean;

}
