import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'workspace_chat_channels' })
export class WorkspaceChatChannelRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  type!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'boolean', name: 'is_archived' })
  isArchived!: boolean;

  @Column({ type: 'boolean', name: 'is_private' })
  isPrivate!: boolean;

}
