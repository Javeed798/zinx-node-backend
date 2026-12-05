import { Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'core_invitation_workspaces' })
export class InvitationWorkspaceRecord {
  @PrimaryColumn({ type: 'uuid', name: 'invitation_id' })
  invitationId!: string;

  @PrimaryColumn({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;
}
