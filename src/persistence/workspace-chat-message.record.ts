import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'workspace_chat_messages' })
export class WorkspaceChatMessageRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'channel_id' })
  channelId!: string;

  @Column({ type: 'text', name: 'content_type' })
  contentType!: string;

  @Column({ type: 'uuid', name: 'parent_id', nullable: true })
  parentId!: string | null;

  @Column({ type: 'uuid', name: 'thread_root_id', nullable: true })
  threadRootId!: string | null;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;

}
