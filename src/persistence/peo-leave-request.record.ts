import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'peo_leave_requests' })
export class PeoLeaveRequestRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'employee_id' })
  employeeId!: string;

  @Column({ type: 'uuid', name: 'leave_type_id' })
  leaveTypeId!: string;

  @Column({ type: 'date', name: 'start_date' })
  startDate!: string;

  @Column({ type: 'date', name: 'end_date' })
  endDate!: string;

  @Column({ type: 'text' })
  status!: string;
}
