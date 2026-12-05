import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'whiteboard_facilitation' })
export class WhiteboardFacilitationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'whiteboard_id' })
  whiteboardId!: string;

  @Column({ type: 'boolean', name: 'is_closed' })
  isClosed!: boolean;

}
