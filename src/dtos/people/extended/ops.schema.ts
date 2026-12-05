import { z } from 'zod';

import { extendedListQuerySchema } from './common.schema.js';

export const contractListQuerySchema = extendedListQuerySchema;
export type ContractListQuery = z.output<typeof contractListQuerySchema>;

export const createContractBodySchema = z.object({
  employeeId: z.string().uuid(),
  contractType: z.enum(['employment', 'contractor', 'intern', 'consultant']).optional(),
  title: z.string().trim().min(1).max(200),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  termsSummary: z.string().trim().max(8000).optional().nullable(),
  documentId: z.string().uuid().optional().nullable(),
});
export type CreateContractBody = z.output<typeof createContractBodySchema>;

export const updateContractBodySchema = createContractBodySchema.partial().extend({
  status: z.enum(['draft', 'active', 'expired', 'terminated']).optional(),
});
export type UpdateContractBody = z.output<typeof updateContractBodySchema>;

export const assetListQuerySchema = extendedListQuerySchema.extend({
  category: z.string().trim().optional(),
});
export type AssetListQuery = z.output<typeof assetListQuerySchema>;

export const createAssetBodySchema = z.object({
  assetTag: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200),
  category: z.enum(['hardware', 'software', 'furniture', 'vehicle', 'other']).optional(),
  serialNumber: z.string().trim().max(120).optional().nullable(),
  assignedTo: z.string().uuid().optional().nullable(),
  purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  purchaseValue: z.number().min(0).optional().nullable(),
  notes: z.string().trim().max(4000).optional().nullable(),
});
export type CreateAssetBody = z.output<typeof createAssetBodySchema>;

export const updateAssetBodySchema = createAssetBodySchema.partial().extend({
  status: z.enum(['available', 'assigned', 'repair', 'retired', 'lost']).optional(),
});
export type UpdateAssetBody = z.output<typeof updateAssetBodySchema>;

export const engagementListQuerySchema = extendedListQuerySchema.omit({ employeeId: true });
export type EngagementListQuery = z.output<typeof engagementListQuerySchema>;

export const createEngagementSurveyBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  questions: z.array(z.object({ id: z.string(), prompt: z.string(), kind: z.string().optional() })).optional(),
  opensAt: z.string().datetime().optional().nullable(),
  closesAt: z.string().datetime().optional().nullable(),
});
export type CreateEngagementSurveyBody = z.output<typeof createEngagementSurveyBodySchema>;

export const updateEngagementSurveyBodySchema = createEngagementSurveyBodySchema.partial().extend({
  status: z.enum(['draft', 'open', 'closed', 'archived']).optional(),
});
export type UpdateEngagementSurveyBody = z.output<typeof updateEngagementSurveyBodySchema>;

export const submitEngagementResponseBodySchema = z.object({
  answers: z.record(z.string(), z.unknown()),
});
export type SubmitEngagementResponseBody = z.output<typeof submitEngagementResponseBodySchema>;

export const hrRequestListQuerySchema = extendedListQuerySchema.extend({
  kind: z.enum(['general', 'it', 'access', 'training', 'payroll', 'other']).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
});
export type HrRequestListQuery = z.output<typeof hrRequestListQuerySchema>;

export const createHrRequestBodySchema = z.object({
  employeeId: z.string().uuid().optional(),
  kind: z.enum(['general', 'it', 'access', 'training', 'payroll', 'other']).optional(),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(8000),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
});
export type CreateHrRequestBody = z.output<typeof createHrRequestBodySchema>;

export const updateHrRequestBodySchema = createHrRequestBodySchema.partial().extend({
  status: z.enum(['open', 'in_progress', 'waiting', 'resolved', 'closed', 'cancelled']).optional(),
  assigneeId: z.string().uuid().optional().nullable(),
});
export type UpdateHrRequestBody = z.output<typeof updateHrRequestBodySchema>;

export const complianceListQuerySchema = extendedListQuerySchema.extend({
  category: z.string().trim().optional(),
});
export type ComplianceListQuery = z.output<typeof complianceListQuerySchema>;

export const createComplianceBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  category: z.enum(['policy', 'training', 'certification', 'audit', 'other']).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  ownerId: z.string().uuid().optional().nullable(),
  evidenceRef: z.string().trim().max(500).optional().nullable(),
  recurrence: z.string().trim().max(80).optional().nullable(),
  notes: z.string().trim().max(4000).optional().nullable(),
});
export type CreateComplianceBody = z.output<typeof createComplianceBodySchema>;

export const updateComplianceBodySchema = createComplianceBodySchema.partial().extend({
  status: z.enum(['pending', 'in_progress', 'completed', 'overdue', 'waived']).optional(),
});
export type UpdateComplianceBody = z.output<typeof updateComplianceBodySchema>;

export const policyListQuerySchema = extendedListQuerySchema.extend({
  category: z.string().trim().optional(),
});
export type PolicyListQuery = z.output<typeof policyListQuerySchema>;

export const createPolicyBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  category: z.enum(['handbook', 'code_of_conduct', 'leave', 'security', 'it', 'other']).optional(),
  summary: z.string().trim().max(2000).optional().nullable(),
  body: z.string().trim().max(20000).optional().nullable(),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  ownerId: z.string().uuid().optional().nullable(),
  requiresAck: z.boolean().optional(),
});
export type CreatePolicyBody = z.output<typeof createPolicyBodySchema>;

export const updatePolicyBodySchema = createPolicyBodySchema.partial().extend({
  status: z.enum(['draft', 'published', 'archived']).optional(),
});
export type UpdatePolicyBody = z.output<typeof updatePolicyBodySchema>;

export const learningListQuerySchema = extendedListQuerySchema.extend({
  category: z.string().trim().optional(),
});
export type LearningListQuery = z.output<typeof learningListQuerySchema>;

export const createLearningCourseBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  category: z.enum(['onboarding', 'compliance', 'skills', 'leadership', 'other']).optional(),
  description: z.string().trim().max(8000).optional().nullable(),
  durationHours: z.number().int().min(0).max(1000).optional().nullable(),
  ownerId: z.string().uuid().optional().nullable(),
});
export type CreateLearningCourseBody = z.output<typeof createLearningCourseBodySchema>;

export const updateLearningCourseBodySchema = createLearningCourseBodySchema.partial().extend({
  status: z.enum(['draft', 'open', 'archived']).optional(),
});
export type UpdateLearningCourseBody = z.output<typeof updateLearningCourseBodySchema>;
