import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'crm_surveys' })
export class CrmSurveyRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  intro!: string | null;

  @Column({ type: 'uuid', name: 'public_token' })
  publicToken!: string;

  @Column({ type: 'text' })
  status!: 'draft' | 'live' | 'closed';

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'crm_survey_questions' })
export class CrmSurveyQuestionRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'survey_id' })
  surveyId!: string;

  @Column({ type: 'int' })
  position!: number;

  @Column({ type: 'text' })
  prompt!: string;

  @Column({ type: 'text' })
  kind!: 'text' | 'choice' | 'rating' | 'nps';

  @Column({ type: 'jsonb' })
  options!: string[];

  @Column({ type: 'boolean' })
  required!: boolean;
}

@Entity({ name: 'crm_survey_responses' })
export class CrmSurveyResponseRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'survey_id' })
  surveyId!: string;

  @Column({ type: 'text', nullable: true })
  email!: string | null;

  @Column({ type: 'text', nullable: true })
  name!: string | null;

  @Column({ type: 'timestamptz', name: 'submitted_at' })
  submittedAt!: Date;
}

@Entity({ name: 'crm_survey_answers' })
export class CrmSurveyAnswerRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'response_id' })
  responseId!: string;

  @Column({ type: 'uuid', name: 'question_id' })
  questionId!: string;

  @Column({ type: 'text' })
  value!: string;
}

@Entity({ name: 'apt_types' })
export class AptTypeRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'int', name: 'duration_minutes' })
  durationMinutes!: number;

  @Column({ type: 'int', name: 'buffer_minutes' })
  bufferMinutes!: number;

  @Column({ type: 'text', nullable: true })
  location!: string | null;

  @Column({ type: 'uuid', name: 'host_user_id', nullable: true })
  hostUserId!: string | null;

  @Column({ type: 'jsonb' })
  hours!: Record<string, Array<{ start: string; end: string }>>;

  @Column({ type: 'boolean', name: 'is_active' })
  isActive!: boolean;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'apt_bookings' })
export class AptBookingRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'type_id' })
  typeId!: string;

  @Column({ type: 'timestamptz', name: 'start_at' })
  startAt!: Date;

  @Column({ type: 'timestamptz', name: 'end_at' })
  endAt!: Date;

  @Column({ type: 'text' })
  status!: 'booked' | 'completed' | 'cancelled' | 'no_show';

  @Column({ type: 'text', name: 'guest_name' })
  guestName!: string;

  @Column({ type: 'text', name: 'guest_email' })
  guestEmail!: string;

  @Column({ type: 'text', name: 'guest_phone', nullable: true })
  guestPhone!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'uuid', name: 'company_id', nullable: true })
  companyId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'cancelled_at', nullable: true })
  cancelledAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'crm_landing_pages' })
export class CrmLandingPageRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  slug!: string;

  @Column({ type: 'text' })
  headline!: string;

  @Column({ type: 'text' })
  body!: string;

  @Column({ type: 'text', name: 'cta_label', nullable: true })
  ctaLabel!: string | null;

  @Column({ type: 'text', name: 'cta_href', nullable: true })
  ctaHref!: string | null;

  @Column({ type: 'boolean' })
  published!: boolean;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'crm_sign_envelopes' })
export class CrmSignEnvelopeRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  title!: string;

  @Column({ type: 'text', name: 'document_body' })
  documentBody!: string;

  @Column({ type: 'text' })
  status!: 'draft' | 'sent' | 'completed' | 'void';

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'sent_at', nullable: true })
  sentAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'completed_at', nullable: true })
  completedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @Column({ type: 'timestamptz', name: 'deleted_at', nullable: true })
  deletedAt!: Date | null;
}

@Entity({ name: 'crm_sign_recipients' })
export class CrmSignRecipientRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'envelope_id' })
  envelopeId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  email!: string;

  @Column({ type: 'uuid', name: 'public_token' })
  publicToken!: string;

  @Column({ type: 'text' })
  status!: 'pending' | 'signed' | 'declined';

  @Column({ type: 'text', name: 'signed_name', nullable: true })
  signedName!: string | null;

  @Column({ type: 'timestamptz', name: 'signed_at', nullable: true })
  signedAt!: Date | null;
}

@Entity({ name: 'crm_sign_events' })
export class CrmSignEventRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'envelope_id' })
  envelopeId!: string;

  @Column({ type: 'uuid', name: 'recipient_id', nullable: true })
  recipientId!: string | null;

  @Column({ type: 'text' })
  action!: string;

  @Column({ type: 'text', nullable: true })
  detail!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
