import { z } from 'zod';

const text = (max: number) => z.string().trim().max(max);
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();
const skillList = z.array(z.string().trim().min(1).max(60)).max(60);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const isoDateTime = z.string().datetime({ offset: true });
const uuid = z.string().uuid();

export const listQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

// --- Jobs ---------------------------------------------------------------------

export const screeningQuestionSchema = z.object({
  id: z.string().min(1).max(40),
  label: text(500).min(1),
  type: z.enum(['short_text', 'long_text', 'yes_no', 'single_choice', 'multi_choice', 'number', 'file', 'date']),
  options: z.array(text(200)).max(30).default([]),
  required: z.boolean().default(false),
  /** Eligibility: answers outside this are flagged (never auto-rejected). */
  knockout: z
    .object({
      equals: z.union([z.string(), z.boolean(), z.number()]).optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      anyOf: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
  kind: z.enum(['screening', 'eligibility']).default('screening'),
});

export const criterionSchema = z.object({
  id: z.string().min(1).max(40),
  label: text(120).min(1),
  description: optText(500),
  weight: z.number().min(0).max(10).default(1),
});

export const interviewRoundSchema = z.object({
  id: z.string().min(1).max(40),
  name: text(120).min(1),
  type: text(40).default('technical'),
  durationMinutes: z.number().int().min(10).max(480).default(60),
  interviewerIds: z.array(uuid).max(20).default([]),
  codingEnabled: z.boolean().default(false),
  criteria: z.array(criterionSchema).max(30).default([]),
});

export const jobBodySchema = z.object({
  title: text(200).min(2),
  code: optText(40),
  departmentId: uuid.nullable().optional(),
  designationId: uuid.nullable().optional(),
  summary: optText(600),
  description: text(40000).default(''),
  responsibilities: optText(20000),
  requiredQualifications: optText(20000),
  preferredQualifications: optText(20000),
  requiredSkills: skillList.default([]),
  preferredSkills: skillList.default([]),
  experienceMin: z.number().min(0).max(60).nullable().optional(),
  experienceMax: z.number().min(0).max(60).nullable().optional(),
  experienceLevel: z.enum(['intern', 'entry', 'mid', 'senior', 'lead', 'executive']).default('mid'),
  educationLevel: optText(60),
  salaryMin: z.number().min(0).nullable().optional(),
  salaryMax: z.number().min(0).nullable().optional(),
  currency: z.string().trim().length(3).toUpperCase().default('USD'),
  salaryPeriod: z.enum(['hour', 'month', 'year']).default('year'),
  salaryVisible: z.boolean().default(true),
  employmentType: z.enum(['full_time', 'part_time', 'contract', 'intern', 'temporary', 'freelance']).default('full_time'),
  workArrangement: z.enum(['onsite', 'remote', 'hybrid']).default('onsite'),
  locations: z.array(text(120).min(1)).max(20).default([]),
  country: optText(80),
  category: optText(80),
  industry: optText(80),
  tags: z.array(text(40).min(1)).max(30).default([]),
  vacancies: z.number().int().min(0).max(9999).default(1),
  visibility: z.enum(['public', 'internal', 'private']).default('public'),
  closesAt: isoDateTime.nullable().optional(),
  isFeatured: z.boolean().default(false),
  questions: z.array(screeningQuestionSchema).max(40).default([]),
  interviewPlan: z.array(interviewRoundSchema).max(15).default([]),
  scorecard: z.array(criterionSchema).max(30).default([]),
  hiringManagerId: uuid.nullable().optional(),
  requisitionId: uuid.nullable().optional(),
  blindReview: z.enum(['inherit', 'on', 'off']).optional(),
  team: z
    .array(z.object({ userId: uuid, role: z.enum(['recruiter', 'hiring_manager', 'interviewer', 'coordinator', 'evaluator']) }))
    .max(50)
    .optional(),
});
export const jobPatchSchema = jobBodySchema.partial();
export type JobBody = z.infer<typeof jobBodySchema>;

export const jobListQuery = listQuery.extend({
  status: z.string().max(20).optional(),
  departmentId: uuid.optional(),
  mine: z.enum(['true', 'false']).optional(),
});

export const publishBody = z.object({ publishAt: isoDateTime.nullable().optional() });

export const stageBody = z.object({
  name: text(80).min(1),
  category: z.enum(['applied', 'screening', 'review', 'shortlisted', 'assessment', 'interview', 'final', 'selected', 'offer', 'hired', 'rejected', 'withdrawn']),
  color: optText(20),
  slaDays: z.number().int().min(0).max(365).nullable().optional(),
  autoTemplate: optText(60),
});
export const stageReorderBody = z.object({ stageIds: z.array(uuid).min(1).max(60) });

// --- Applications -------------------------------------------------------------

export const applicationListQuery = listQuery.extend({
  jobId: uuid.optional(),
  stageId: uuid.optional(),
  category: z.string().max(20).optional(),
  status: z.enum(['active', 'rejected', 'withdrawn', 'hired', 'all']).optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  source: z.string().max(40).optional(),
  recruiterId: uuid.optional(),
  sort: z.enum(['recent', 'score', 'name', 'stage']).optional(),
});

export const candidateInputSchema = z.object({
  firstName: text(80).min(1),
  lastName: text(80).default(''),
  email: z.string().trim().toLowerCase().email().max(254),
  phone: optText(40),
  headline: optText(200),
  currentCompany: optText(120),
  currentDesignation: optText(120),
  location: optText(120),
  totalExperienceYears: z.number().min(0).max(60).nullable().optional(),
  skills: skillList.optional(),
  links: z.record(z.string(), z.string().max(400)).optional(),
  source: text(40).default('sourced'),
  sourceDetail: optText(200),
  tags: z.array(text(40).min(1)).max(30).optional(),
});

export const createApplicationBody = z.object({
  jobId: uuid,
  candidateId: uuid.optional(),
  candidate: candidateInputSchema.optional(),
  stageId: uuid.optional(),
  source: text(40).optional(),
  coverLetter: optText(10000),
});

export const moveBody = z.object({
  stageId: uuid,
  /** Optimistic concurrency: the stage the client saw. A mismatch returns 409 STALE_STAGE. */
  expectedStageId: uuid.optional(),
  note: optText(2000),
  notify: z.boolean().default(false),
  templateId: uuid.optional(),
});

export const rejectBody = z.object({
  reasonId: uuid.nullable().optional(),
  note: optText(2000),
  notify: z.boolean().default(true),
  templateId: uuid.optional(),
  delayHours: z.number().int().min(0).max(168).optional(),
});

export const bulkBody = z.object({
  applicationIds: z.array(uuid).min(1).max(500),
  action: z.enum(['move', 'reject', 'shortlist', 'assign', 'email', 'tag']),
  stageId: uuid.optional(),
  reasonId: uuid.nullable().optional(),
  note: optText(2000),
  recruiterId: uuid.nullable().optional(),
  templateId: uuid.optional(),
  subject: optText(300),
  body: optText(20000),
  tags: z.array(text(40)).max(20).optional(),
  notify: z.boolean().default(false),
});

export const noteBody = z.object({
  body: text(10000).min(1),
  kind: z.enum(['note', 'comment']).default('note'),
  visibility: z.enum(['team', 'private']).default('team'),
  applicationId: uuid.nullable().optional(),
  mentions: z.array(uuid).max(20).default([]),
});

export const applicationPatchBody = z.object({
  recruiterId: uuid.nullable().optional(),
  rating: z.number().int().min(1).max(5).nullable().optional(),
});

export const candidatePatchBody = candidateInputSchema.partial().extend({
  education: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
  experience: z.array(z.record(z.string(), z.unknown())).max(40).optional(),
  ownerId: uuid.nullable().optional(),
});

export const compareQuery = z.object({ ids: z.string().min(1) });

export const emailBody = z.object({
  applicationId: uuid.optional(),
  candidateId: uuid.optional(),
  templateId: uuid.optional(),
  subject: text(300).min(1),
  body: text(20000).min(1),
});

// --- Settings -----------------------------------------------------------------

export const reasonBody = z.object({
  label: text(200).min(1),
  category: z.enum(['company', 'candidate']).default('company'),
  isActive: z.boolean().default(true),
});

export const templateBody = z.object({
  category: text(60).min(1),
  name: text(120).min(1),
  subject: text(300).min(1),
  body: text(20000).min(1),
  isActive: z.boolean().default(true),
});

export const companyBody = z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,60}$/).optional(),
  name: text(120).min(1).optional(),
  tagline: optText(200),
  about: optText(10000),
  logoUrl: optText(500),
  coverUrl: optText(500),
  website: optText(300),
  industry: optText(80),
  companySize: optText(40),
  headquarters: optText(120),
  brandColor: optText(20),
  benefits: z.array(text(120)).max(30).optional(),
  socialLinks: z.record(z.string(), z.string().max(300)).optional(),
  careersEnabled: z.boolean().optional(),
});

// --- Scheduling ---------------------------------------------------------------

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
export const availabilityBody = z.object({
  timezone: z.string().min(1).max(64),
  weekly: z.array(z.object({ day: z.number().int().min(0).max(6), start: hhmm, end: hhmm })).max(50),
  bufferMinutes: z.number().int().min(0).max(120).default(10),
  maxPerDay: z.number().int().min(1).max(20).default(4),
});
export const busyBody = z.object({ startsAt: isoDateTime, endsAt: isoDateTime, reason: optText(200) });

export const slotQuery = z.object({
  interviewerIds: z.string().min(1),
  durationMinutes: z.coerce.number().int().min(10).max(480).default(60),
  from: isoDate,
  to: isoDate,
  timezone: z.string().max(64).default('UTC'),
  mode: z.enum(['all', 'any']).default('all'),
  excludeInterviewId: uuid.optional(),
});

export const interviewBody = z.object({
  applicationId: uuid,
  title: text(200).min(1),
  type: text(40).default('technical'),
  format: z.enum(['video', 'phone', 'onsite']).default('video'),
  roundKey: optText(40),
  startsAt: isoDateTime,
  durationMinutes: z.number().int().min(10).max(480).default(60),
  bufferMinutes: z.number().int().min(0).max(120).default(0),
  timezone: z.string().max(64).default('UTC'),
  location: optText(300),
  instructions: optText(10000),
  interviewers: z.array(z.object({ userId: uuid, role: z.enum(['lead', 'interviewer', 'shadow', 'observer']).default('interviewer') })).min(1).max(20),
  allowReschedule: z.boolean().default(true),
  recordingEnabled: z.boolean().default(false),
  codingEnabled: z.boolean().default(false),
  codingQuestionIds: z.array(uuid).max(10).default([]),
  scorecard: z.array(criterionSchema).max(30).optional(),
  notify: z.boolean().default(true),
  force: z.boolean().default(false),
});

export const rescheduleBody = z.object({
  startsAt: isoDateTime,
  durationMinutes: z.number().int().min(10).max(480).optional(),
  timezone: z.string().max(64).optional(),
  reason: optText(500),
  notify: z.boolean().default(true),
  force: z.boolean().default(false),
});

export const cancelBody = z.object({ reason: optText(500), notify: z.boolean().default(true) });

export const interviewListQuery = z.object({
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  mine: z.enum(['true', 'false']).optional(),
  status: z.string().max(30).optional(),
  jobId: uuid.optional(),
  applicationId: uuid.optional(),
});

export const schedulingLinkBody = z.object({
  applicationId: uuid,
  title: text(200).min(1),
  type: text(40).default('technical'),
  format: z.enum(['video', 'phone', 'onsite']).default('video'),
  durationMinutes: z.number().int().min(10).max(480).default(60),
  interviewerIds: z.array(uuid).min(1).max(10),
  from: isoDate,
  to: isoDate,
  timezone: z.string().max(64).default('UTC'),
  instructions: optText(5000),
  codingEnabled: z.boolean().default(false),
  expiresInDays: z.number().int().min(1).max(30).default(7),
  maxSlots: z.number().int().min(1).max(60).default(20),
});

// --- Feedback -----------------------------------------------------------------

export const feedbackBody = z.object({
  applicationId: uuid,
  interviewId: uuid.nullable().optional(),
  ratings: z
    .array(z.object({ criterionId: z.string().max(40), label: text(120), score: z.number().int().min(1).max(5).nullable(), note: optText(2000) }))
    .max(40),
  strengths: optText(5000),
  improvements: optText(5000),
  summary: optText(10000),
  recommendation: z.enum(['strong_hire', 'hire', 'hold', 'reject']).nullable().optional(),
  submit: z.boolean().default(false),
});

// --- Questions & assessments --------------------------------------------------

export const testCaseSchema = z.object({
  id: z.string().min(1).max(40),
  input: z.string().max(100_000).default(''),
  expected: z.string().max(100_000).default(''),
  hidden: z.boolean().default(false),
  weight: z.number().min(0).max(100).default(1),
  label: optText(120),
});

export const codingConfigSchema = z.object({
  examples: z.array(z.object({ input: z.string().max(5000), output: z.string().max(5000), explanation: optText(2000) })).max(10).default([]),
  constraints: optText(5000),
  inputFormat: optText(5000),
  outputFormat: optText(5000),
  starterCode: z.record(z.string(), z.string().max(50_000)).default({}),
  testCases: z.array(testCaseSchema).max(100).default([]),
  allowedLanguages: z.array(z.string().max(30)).max(20).default([]),
  timeLimitMs: z.number().int().min(100).max(20_000).default(3000),
  memoryLimitMb: z.number().int().min(16).max(1024).default(256),
  expectedComplexity: optText(200),
  evaluationCriteria: optText(5000),
  compareMode: z.enum(['exact', 'trim', 'tokens']).default('trim'),
});

export const sqlConfigSchema = z.object({
  schema: z.string().max(100_000),
  seed: z.string().max(200_000).default(''),
  expectedQuery: z.string().max(20_000),
  orderMatters: z.boolean().default(false),
});

export const questionBody = z.object({
  type: z.enum(['mcq', 'multi', 'coding', 'sql', 'text', 'file', 'logical', 'aptitude']),
  title: text(300).min(1),
  prompt: text(100_000).default(''),
  difficulty: z.enum(['easy', 'medium', 'hard', 'expert']).default('medium'),
  category: optText(80),
  skills: skillList.default([]),
  tags: z.array(text(40)).max(30).default([]),
  points: z.number().int().min(0).max(1000).default(10),
  options: z.array(z.object({ id: z.string().max(40), text: text(2000), correct: z.boolean().default(false) })).max(20).default([]),
  expectedAnswer: optText(20_000),
  coding: codingConfigSchema.nullable().optional(),
  sqlConfig: sqlConfigSchema.nullable().optional(),
  timeLimitSeconds: z.number().int().min(10).max(14_400).nullable().optional(),
  isActive: z.boolean().default(true),
});

export const questionListQuery = listQuery.extend({
  type: z.string().max(20).optional(),
  difficulty: z.string().max(20).optional(),
  skill: z.string().max(60).optional(),
  category: z.string().max(80).optional(),
});

/**
 * Camera proctoring for an assessment. `required` blocks the start until the candidate grants
 * camera access; `optional` asks but lets them continue. Detection runs in the candidate's
 * browser; the server stores signals and occasional stills for a human reviewer.
 */
export const proctoringSettings = z
  .object({
    camera: z.enum(['off', 'optional', 'required']).default('off'),
    snapshotIntervalSeconds: z.number().int().min(15).max(600).default(60),
    requireFullscreen: z.boolean().default(false),
    blockCopy: z.boolean().default(false),
    detectMultipleScreens: z.boolean().default(true),
    retentionDays: z.number().int().min(7).max(365).default(90),
    microphone: z.enum(['off', 'optional', 'required']).default('off'),
    screenCapture: z.enum(['off', 'optional', 'required']).default('off'),
    identityCheck: z.boolean().default(false),
    objectDetection: z.boolean().default(true),
    singleSession: z.boolean().default(true),
  })
  .partial();
export type ProctoringSettings = z.infer<typeof proctoringSettings>;

export const proctoringConsentBody = z.object({
  camera: z.enum(['granted', 'denied', 'unavailable']),
  microphone: z.enum(['granted', 'denied', 'unavailable']).optional(),
  screen: z.enum(['granted', 'denied', 'unavailable']).optional(),
  screens: z.number().int().min(1).max(16).nullable().optional(),
  device: z.string().trim().max(120).nullable().optional(),
});

export const proctoringSnapshotMeta = z.object({
  reason: z.enum(['interval', 'no_face', 'multiple_faces', 'looking_away', 'consent', 'object', 'identity', 'face_mismatch']).default('interval'),
  kind: z.enum(['camera', 'screen', 'id_document']).default('camera'),
  faces: z.coerce.number().int().min(0).max(20).optional(),
  questionId: z.string().uuid().optional(),
});

export const assessmentBody = z.object({
  name: text(200).min(1),
  description: optText(10_000),
  kind: z.enum(['coding', 'quiz', 'mixed', 'assignment', 'aptitude', 'sql']).default('mixed'),
  durationMinutes: z.number().int().min(5).max(600).default(60),
  randomize: z.boolean().default(false),
  pickCount: z.number().int().min(1).max(200).nullable().optional(),
  passScorePct: z.number().int().min(0).max(100).default(60),
  items: z.array(z.object({ questionId: uuid, points: z.number().int().min(0).max(1000).optional(), section: optText(80) })).max(200),
  allowedLanguages: z.array(z.string().max(30)).max(20).default([]),
  settings: z
    .object({
      shuffleOptions: z.boolean().default(false),
      showResults: z.boolean().default(false),
      trackTabSwitches: z.boolean().default(true),
      blockPaste: z.boolean().default(false),
      instructions: optText(10_000),
      proctoring: proctoringSettings,
    })
    .partial()
    .default({}),
  status: z.enum(['draft', 'active', 'archived']).default('active'),
});

export const inviteBody = z.object({
  assessmentId: uuid,
  applicationIds: z.array(uuid).min(1).max(200),
  expiresInDays: z.number().int().min(1).max(60).default(7),
  notify: z.boolean().default(true),
  moveToStageId: uuid.optional(),
});

export const gradeBody = z.object({
  scores: z.array(z.object({ questionId: uuid, score: z.number().min(0).max(1000), comment: optText(2000) })).max(200),
  reviewerNotes: optText(10_000),
});

export const runCodeBody = z.object({
  language: z.string().min(1).max(30),
  files: z.array(z.object({ path: z.string().min(1).max(200), content: z.string().max(200_000) })).min(1).max(20),
  entry: z.string().max(200).optional(),
  stdin: z.string().max(100_000).default(''),
  questionId: uuid.optional(),
  mode: z.enum(['run', 'test', 'submit']).default('run'),
  interviewId: uuid.optional(),
  customTests: z.array(z.object({ input: z.string().max(100_000), expected: z.string().max(100_000).optional() })).max(20).optional(),
});

// --- Offers -------------------------------------------------------------------

export const offerBody = z.object({
  applicationId: uuid,
  jobTitle: text(200).min(1),
  designationId: uuid.nullable().optional(),
  departmentId: uuid.nullable().optional(),
  reportingManagerId: uuid.nullable().optional(),
  employmentType: z.enum(['full_time', 'part_time', 'contract', 'intern']).default('full_time'),
  workLocation: optText(200),
  joiningDate: isoDate,
  baseSalary: z.number().min(0).max(1_000_000_000),
  currency: z.string().trim().length(3).toUpperCase().default('USD'),
  payFrequency: z.enum(['hour', 'month', 'year']).default('year'),
  bonus: z.number().min(0).nullable().optional(),
  equity: optText(500),
  benefits: optText(5000),
  components: z.array(z.object({ label: text(120), amount: z.number(), frequency: text(20).default('year') })).max(30).default([]),
  letterHtml: optText(200_000),
  expiresAt: isoDate.nullable().optional(),
  approverIds: z.array(uuid).max(10).default([]),
});
export const offerPatchBody = offerBody.omit({ applicationId: true }).partial();

export const decisionBody = z.object({ comment: optText(2000) });

export const hireBody = z.object({
  employeeCode: optText(40),
  enableLogin: z.boolean().default(true),
  roleId: uuid.optional(),
  linkEmployeeId: uuid.optional(),
});

// --- Analytics ----------------------------------------------------------------

export const analyticsQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  jobId: uuid.optional(),
  departmentId: uuid.optional(),
  recruiterId: uuid.optional(),
});

export const exportQuery = analyticsQuery.extend({
  report: z.enum(['applications', 'funnel', 'jobs', 'interviews', 'offers', 'sources', 'recruiters', 'interviewers', 'hiring_managers', 'time_to_fill', 'drop_off']).default('applications'),
  format: z.enum(['csv', 'xlsx']).default('csv'),
});

export const assessmentAnalyticsQuery = z.object({ from: isoDate.optional(), to: isoDate.optional(), jobId: uuid.optional() });

export const assessmentAnalyticsExportQuery = assessmentAnalyticsQuery.extend({
  format: z.enum(['csv', 'xlsx']).default('xlsx'),
  sheet: z.enum(['attempts', 'items']).default('attempts'),
});

// --- Careers / candidate ------------------------------------------------------

export const careersSearchQuery = z.object({
  q: z.string().trim().max(200).optional(),
  location: z.string().trim().max(120).optional(),
  locations: z.string().max(600).optional(),
  company: z.string().trim().max(400).optional(),
  category: z.string().max(400).optional(),
  experienceLevel: z.string().max(200).optional(),
  employmentType: z.string().max(200).optional(),
  workArrangement: z.string().max(100).optional(),
  industry: z.string().max(400).optional(),
  education: z.string().max(60).optional(),
  salaryMin: z.coerce.number().min(0).optional(),
  salaryMax: z.coerce.number().min(0).optional(),
  postedWithinDays: z.coerce.number().int().min(1).max(365).optional(),
  skills: z.string().max(400).optional(),
  featured: z.enum(['true', 'false']).optional(),
  sort: z.enum(['relevance', 'recent', 'salary']).default('relevance'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(25),
});

export const candidateRegisterBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8).max(128),
  firstName: text(80).min(1),
  lastName: text(80).default(''),
});
export const candidateLoginBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(128),
});
export const googleLoginBody = z.object({ credential: z.string().min(20).max(5000) });
export const linkedinLoginBody = z.object({ code: z.string().min(4).max(2000), redirectUri: z.string().url().optional() });
export const refreshBody = z.object({ refreshToken: z.string().min(20).max(200) });

const historyItem = z.object({
  title: optText(200),
  company: optText(200),
  location: optText(120),
  startDate: optText(20),
  endDate: optText(20),
  current: z.boolean().optional(),
  description: optText(5000),
});
const educationItem = z.object({
  degree: optText(200),
  field: optText(200),
  institution: optText(200),
  startYear: z.number().int().min(1900).max(2100).nullable().optional(),
  endYear: z.number().int().min(1900).max(2100).nullable().optional(),
  grade: optText(40),
});

export const profileBody = z.object({
  firstName: text(80).min(1).optional(),
  lastName: text(80).optional(),
  headline: optText(200),
  summary: optText(5000),
  phone: optText(40),
  photoUrl: optText(500),
  location: optText(120),
  totalExperienceYears: z.number().min(0).max(60).nullable().optional(),
  currentCompany: optText(200),
  currentDesignation: optText(200),
  employmentHistory: z.array(historyItem).max(40).optional(),
  education: z.array(educationItem).max(20).optional(),
  skills: skillList.optional(),
  softSkills: skillList.optional(),
  certifications: z.array(z.object({ name: text(200), issuer: optText(200), year: z.number().int().nullable().optional(), url: optText(500) })).max(40).optional(),
  projects: z.array(z.object({ name: text(200), description: optText(5000), url: optText(500), skills: skillList.optional() })).max(40).optional(),
  portfolioUrl: optText(500),
  linkedinUrl: optText(500),
  githubUrl: optText(500),
  websiteUrl: optText(500),
  preferredLocations: z.array(text(120)).max(20).optional(),
  expectedSalary: z.number().min(0).nullable().optional(),
  salaryCurrency: z.string().trim().length(3).toUpperCase().optional(),
  noticePeriodDays: z.number().int().min(0).max(365).nullable().optional(),
  employmentPreferences: z
    .object({ types: z.array(z.string().max(30)).max(10).optional(), arrangements: z.array(z.string().max(30)).max(5).optional(), relocate: z.boolean().optional() })
    .optional(),
  notificationPrefs: z.object({ email: z.boolean().optional(), inApp: z.boolean().optional(), jobAlerts: z.boolean().optional(), sms: z.boolean().optional() }).optional(),
  openToWork: z.boolean().optional(),
});

export const applyBody = z.object({
  resumeId: uuid.optional(),
  coverLetter: optText(10_000),
  answers: z.array(z.object({ questionId: z.string().max(40), value: z.union([z.string().max(10_000), z.boolean(), z.number(), z.array(z.string().max(500))]) })).max(60).default([]),
  expectedSalary: z.number().min(0).nullable().optional(),
  salaryCurrency: z.string().trim().length(3).toUpperCase().optional(),
  noticePeriodDays: z.number().int().min(0).max(365).nullable().optional(),
  source: z.string().max(40).optional(),
  documentIds: z.array(uuid).max(10).default([]),
  /** First-touch marketing context captured by the careers site. */
  attribution: z
    .object({
      utmSource: z.string().trim().max(100).optional(),
      utmMedium: z.string().trim().max(100).optional(),
      utmCampaign: z.string().trim().max(150).optional(),
      utmTerm: z.string().trim().max(150).optional(),
      utmContent: z.string().trim().max(150).optional(),
      referrer: z.string().trim().max(300).optional(),
      landingPath: z.string().trim().max(300).optional(),
      firstSeenAt: z.string().datetime().optional(),
    })
    .optional(),
  /** Employee referral link code (`?ref=`). */
  referralCode: z.string().trim().regex(/^[A-Za-z0-9_-]{6,32}$/).optional(),
});

export const alertBody = z.object({
  name: text(120).min(1),
  criteria: careersSearchQuery.partial().omit({ page: true, pageSize: true, sort: true }),
  frequency: z.enum(['instant', 'daily', 'weekly']).default('daily'),
  isActive: z.boolean().default(true),
});

export const interviewResponseBody = z.object({
  response: z.enum(['accepted', 'declined', 'reschedule_requested']),
  note: optText(1000),
});

export const pickSlotBody = z.object({ startsAt: isoDateTime, timezone: z.string().max(64).optional() });

export const assessmentAnswerBody = z.object({
  questionId: uuid,
  answer: z.union([
    z.object({ kind: z.literal('choice'), optionIds: z.array(z.string().max(40)).max(20) }),
    z.object({ kind: z.literal('text'), text: z.string().max(50_000) }),
    z.object({ kind: z.literal('code'), language: z.string().max(30), code: z.string().max(200_000) }),
    z.object({ kind: z.literal('sql'), query: z.string().max(50_000) }),
    z.object({ kind: z.literal('file'), fileId: uuid, fileName: z.string().max(200) }),
  ]),
});

export const integrityBody = z.object({ event: z.enum(['tab_switch', 'paste', 'fullscreen_exit', 'copy']) });
/** Signals the candidate's browser may report. */
export const integrityEventType = z.enum([
  'tab_switch',
  'paste',
  'copy',
  'fullscreen_exit',
  'focus_lost',
  'no_face',
  'multiple_faces',
  'looking_away',
  'camera_off',
  'multi_screen',
  'code_burst',
  'devtools_open',
  'vm_suspected',
  'prohibited_object',
  'voice_detected',
  'screen_share_stopped',
  'face_mismatch',
]);
/** Signals only the server raises (it sees every session; a browser could not be trusted to). */
export const SERVER_SIGNALS = ['concurrent_session', 'network_change', 'device_change'] as const;

const activityDelta = z.object({
  ms: z.number().int().min(0).max(120_000).default(0),
  visits: z.number().int().min(0).max(100).default(0),
  keys: z.number().int().min(0).max(20_000).default(0),
  deletes: z.number().int().min(0).max(20_000).default(0),
  insertedChars: z.number().int().min(0).max(200_000).default(0),
  pastedChars: z.number().int().min(0).max(200_000).default(0),
  /** Inter-key interval aggregates (ms) for keys typed in quick succession: count, sum, sum of squares. */
  ikiN: z.number().int().min(0).max(20_000).default(0),
  ikiSum: z.number().min(0).max(1e8).default(0),
  ikiSumSq: z.number().min(0).max(1e12).default(0),
});
export type ActivityDelta = z.infer<typeof activityDelta>;

export const heartbeatBody = z.object({
  sessionKey: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  questionId: z.string().uuid().nullable().optional(),
  visible: z.boolean().default(true),
  activity: z.record(z.string().uuid(), activityDelta).refine((r) => Object.keys(r).length <= 50, 'Too many questions').default({}),
  environment: z
    .object({
      screens: z.number().int().min(1).max(16).nullable().optional(),
      screen: z.string().max(40).optional(),
      pixelRatio: z.number().min(0.5).max(8).optional(),
      timezone: z.string().max(60).optional(),
      language: z.string().max(35).optional(),
      gpu: z.string().max(160).optional(),
      cores: z.number().int().min(1).max(512).optional(),
      memoryGb: z.number().min(0.25).max(1024).optional(),
      touch: z.boolean().optional(),
    })
    .optional(),
});

export const proctorActionBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('warn'), message: text(500).min(1) }),
  z.object({ kind: z.literal('extend'), minutes: z.number().int().min(1).max(240) }),
  z.object({ kind: z.literal('terminate'), message: text(500).min(1) }),
  z.object({ kind: z.literal('identity'), verdict: z.enum(['verified', 'mismatch', 'unclear']), message: optText(500) }),
]);

export const offerResponseBody = z.object({ decision: z.enum(['accept', 'decline']), reason: optText(2000), signature: optText(200) });

// --- Webhooks -----------------------------------------------------------------

export const webhookBody = z.object({
  name: text(120).min(1),
  url: z.string().trim().min(8).max(2048),
  events: z.array(z.string().trim().min(3).max(80)).max(50).default([]),
  active: z.boolean().default(true),
});

export const webhookDeliveriesQuery = z.object({
  status: z.enum(['pending', 'sending', 'delivered', 'failed', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
