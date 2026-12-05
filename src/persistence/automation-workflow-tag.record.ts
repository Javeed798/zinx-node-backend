import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'automation_workflow_tags' })
export class AutomationWorkflowTagRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  color!: string;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

}
