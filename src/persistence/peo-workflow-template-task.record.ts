import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'peo_workflow_template_tasks' })
export class PeoWorkflowTemplateTaskRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'template_id' })
  templateId!: string;

  @Column({ type: 'int' })
  position!: number;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'text', name: 'task_type' })
  taskType!: string;

  @Column({ type: 'boolean', name: 'is_required' })
  isRequired!: boolean;

  @Column({ type: 'text', name: 'assignee_role' })
  assigneeRole!: string;

  @Column({ type: 'text', name: 'due_anchor' })
  dueAnchor!: string;

  @Column({ type: 'int', name: 'due_offset_days', nullable: true })
  dueOffsetDays!: number | null;

  @Column({ type: 'boolean', name: 'requires_review' })
  requiresReview!: boolean;

  @Column({ type: 'int', name: 'depends_on_position', nullable: true })
  dependsOnPosition!: number | null;

  @Column({ type: 'int', name: 'estimated_minutes', nullable: true })
  estimatedMinutes!: number | null;

  @Column({ type: 'text', nullable: true })
  instructions!: string | null;

  @Column({ type: 'text', name: 'external_url', nullable: true })
  externalUrl!: string | null;

  @Column({ type: 'jsonb', name: 'form_fields', nullable: true })
  formFields!: Record<string, unknown> | null;

}
