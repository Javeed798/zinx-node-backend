import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'whiteboard_video_sessions' })
export class WhiteboardVideoSessionRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'whiteboard_id' })
  whiteboardId!: string;

  @Column({ type: 'text' })
  provider!: string;

  @Column({ type: 'text', name: 'room_name' })
  roomName!: string;

  @Column({ type: 'timestamptz', name: 'started_at' })
  startedAt!: Date;

  @Column({ type: 'timestamptz', name: 'ended_at', nullable: true })
  endedAt!: Date | null;

}
