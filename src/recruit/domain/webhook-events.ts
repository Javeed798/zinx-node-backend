/**
 * Public integration contract for recruiting webhooks.
 *
 * Internal timeline event types (`ats_application_events.type`) are an implementation
 * detail and may change; this catalog is the stable, versioned surface. Payloads are
 * "thin": identifiers plus an allow-listed set of non-personal fields. Consumers fetch
 * anything else through the API with their own credentials, so candidate PII, private
 * notes and free-text reasons never leave the system through a webhook.
 */

export const WEBHOOK_SCHEMA_VERSION = '2026-12-01';

export const WEBHOOK_TEST_EVENT = 'webhook.test';

type EventSpec = {
  /** Internal `recordEvent` types that publish this event. */
  sources: readonly string[];
  /** Keys copied from the internal event's `data`; everything else is dropped. */
  fields: readonly string[];
  group: 'candidate' | 'application' | 'interview' | 'assessment' | 'offer';
  description: string;
};

export const WEBHOOK_EVENTS = {
  'candidate.erased': {
    sources: ['erased'],
    fields: [],
    group: 'candidate',
    description: 'A candidate\'s personal data was erased; erase your copy too (GDPR Art. 19)',
  },
  'application.created': {
    sources: ['applied'],
    fields: ['source', 'matchScore'],
    group: 'application',
    description: 'A candidate applied or was added to a job',
  },
  'application.stage_changed': {
    sources: ['stage_changed', 'shortlisted'],
    fields: ['stageName', 'automatic'],
    group: 'application',
    description: 'An application moved to another pipeline stage',
  },
  'application.rejected': {
    sources: ['rejected'],
    fields: ['reasonId', 'notified'],
    group: 'application',
    description: 'An application was rejected',
  },
  'application.withdrawn': {
    sources: ['withdrawn'],
    fields: [],
    group: 'application',
    description: 'The candidate withdrew their application',
  },
  'application.hired': {
    sources: ['hired'],
    fields: ['employeeId', 'offerId', 'linkedExisting'],
    group: 'application',
    description: 'The candidate was hired and an employee record linked',
  },
  'interview.scheduled': {
    sources: ['interview_scheduled'],
    fields: ['interviewId', 'startsAt', 'selfScheduled'],
    group: 'interview',
    description: 'An interview was scheduled',
  },
  'interview.rescheduled': {
    sources: ['interview_rescheduled'],
    fields: ['interviewId', 'from', 'to'],
    group: 'interview',
    description: 'An interview moved to a new time',
  },
  'interview.cancelled': {
    sources: ['interview_cancelled'],
    fields: ['interviewId'],
    group: 'interview',
    description: 'An interview was cancelled',
  },
  'interview.completed': {
    sources: ['interview_completed'],
    fields: ['interviewId'],
    group: 'interview',
    description: 'An interview finished',
  },
  'interview.feedback_submitted': {
    sources: ['feedback_submitted'],
    fields: ['feedbackId', 'interviewId', 'recommendation', 'overallScore'],
    group: 'interview',
    description: 'An interviewer submitted a scorecard',
  },
  'assessment.invited': {
    sources: ['assessment_sent'],
    fields: ['inviteId', 'assessmentId', 'expiresAt'],
    group: 'assessment',
    description: 'A candidate was invited to an assessment',
  },
  'assessment.submitted': {
    sources: ['assessment_submitted'],
    fields: ['inviteId', 'automatic'],
    group: 'assessment',
    description: 'A candidate submitted (or was auto-submitted from) an assessment',
  },
  'assessment.graded': {
    sources: ['assessment_graded'],
    fields: ['inviteId', 'scorePct', 'passed'],
    group: 'assessment',
    description: 'An assessment attempt was fully graded',
  },
  'offer.created': {
    sources: ['offer_created'],
    fields: ['offerId', 'version'],
    group: 'offer',
    description: 'An offer (or a new offer version) was drafted',
  },
  'offer.approved': {
    sources: ['offer_approved'],
    fields: ['offerId', 'automatic'],
    group: 'offer',
    description: 'An offer approval step completed',
  },
  'offer.sent': {
    sources: ['offer_sent'],
    fields: ['offerId'],
    group: 'offer',
    description: 'An offer was sent to the candidate',
  },
  'offer.accepted': {
    sources: ['offer_accepted'],
    fields: ['offerId'],
    group: 'offer',
    description: 'The candidate accepted and signed an offer',
  },
  'offer.declined': {
    sources: ['offer_declined'],
    fields: ['offerId'],
    group: 'offer',
    description: 'The candidate declined an offer',
  },
  'offer.withdrawn': {
    sources: ['offer_withdrawn'],
    fields: ['offerId'],
    group: 'offer',
    description: 'An offer was withdrawn',
  },
} as const satisfies Record<string, EventSpec>;

export type WebhookEventType = keyof typeof WEBHOOK_EVENTS;

export const WEBHOOK_EVENT_TYPES = Object.keys(WEBHOOK_EVENTS) as WebhookEventType[];

const BY_SOURCE: ReadonlyMap<string, WebhookEventType> = new Map(
  WEBHOOK_EVENT_TYPES.flatMap((type) => WEBHOOK_EVENTS[type].sources.map((source) => [source, type] as const)),
);

export function isWebhookEventType(value: string): value is WebhookEventType {
  return Object.hasOwn(WEBHOOK_EVENTS, value);
}

/** Public event type for an internal timeline event, or null when it is not published. */
export function webhookEventFor(internalType: string): WebhookEventType | null {
  return BY_SOURCE.get(internalType) ?? null;
}

export type WebhookEventData = {
  applicationId: string | null;
  candidateId: string | null;
  fromStageId: string | null;
  toStageId: string | null;
  actor: { type: 'user' | 'candidate' | 'system'; id: string | null };
  [field: string]: unknown;
};

/** Builds the thin, allow-listed `data` object for a published event. */
export function webhookData(
  type: WebhookEventType,
  event: {
    applicationId: string | null;
    candidateId: string | null;
    fromStageId?: string | null;
    toStageId?: string | null;
    actor: { type: 'user' | 'candidate' | 'system'; id: string | null };
    data?: Record<string, unknown>;
  },
): WebhookEventData {
  const out: WebhookEventData = {
    applicationId: event.applicationId,
    candidateId: event.candidateId,
    fromStageId: event.fromStageId ?? null,
    toStageId: event.toStageId ?? null,
    actor: { type: event.actor.type, id: event.actor.id },
  };
  const source = event.data ?? {};
  for (const field of WEBHOOK_EVENTS[type].fields) {
    if (Object.hasOwn(source, field) && isScalar(source[field])) out[field] = source[field];
  }
  return out;
}

/** An endpoint subscribed to `[]` receives every event; otherwise only the listed ones. */
export function subscribes(events: readonly string[], type: string): boolean {
  return type === WEBHOOK_TEST_EVENT || events.length === 0 || events.includes(type);
}

export type WebhookEnvelope = {
  id: string;
  type: string;
  version: string;
  timestamp: string;
  workspaceId: string;
  data: Record<string, unknown>;
};

export function webhookEnvelope(event: { id: string; type: string; occurredAt: string; workspaceId: string; payload: Record<string, unknown> }): WebhookEnvelope {
  return {
    id: event.id,
    type: event.type,
    version: WEBHOOK_SCHEMA_VERSION,
    timestamp: event.occurredAt,
    workspaceId: event.workspaceId,
    data: event.payload,
  };
}

function isScalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}
