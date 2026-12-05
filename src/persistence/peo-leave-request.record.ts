import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'peo_leave_requests' })
export class PeoLeaveRequestRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'leave_type_id' })
  leaveTypeId!: string;

  @Column({ type: 'text' })
  status!: string;

}
