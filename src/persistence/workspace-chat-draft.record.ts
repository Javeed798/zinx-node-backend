import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'workspace_chat_drafts' })
export class WorkspaceChatDraftRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'uuid', name: 'channel_id', nullable: true })
  channelId!: string | null;

  @Column({ type: 'text' })
  body!: string;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

}
