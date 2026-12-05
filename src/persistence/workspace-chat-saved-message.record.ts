import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'workspace_chat_saved_messages' })
export class WorkspaceChatSavedMessageRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'uuid', name: 'message_id' })
  messageId!: string;

  @Column({ type: 'timestamptz', name: 'saved_at' })
  savedAt!: Date;

}
