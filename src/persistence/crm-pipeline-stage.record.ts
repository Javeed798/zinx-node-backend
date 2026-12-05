import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'crm_pipeline_stages' })
export class CrmPipelineStageRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'pipeline_id' })
  pipelineId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'int', name: 'sort_order' })
  sortOrder!: number;

  @Column({ type: 'int' })
  probability!: number;

  @Column({ type: 'boolean', name: 'is_won' })
  isWon!: boolean;

  @Column({ type: 'boolean', name: 'is_lost' })
  isLost!: boolean;

}
