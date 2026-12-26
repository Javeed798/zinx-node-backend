import { z } from 'zod';

import { SETTINGS_SECTIONS } from '../services/workspace-settings.types.js';

const hexColor = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

const notificationChannel = z.enum(['in_app', 'email', 'slack']);
const notificationEvent = z.enum([
  'task_assigned',
  'task_commented',
  'project_invite',
  'mention',
  'leave_request',
  'document_shared',
  'security_alert',
]);

export const brandingSettingsSchema = z
  .object({
    accentColor: hexColor.optional(),
    primaryColor: hexColor.optional(),
    secondaryColor: hexColor.optional(),
    logoUrl: z.string().url().nullable().optional(),
    faviconUrl: z.string().url().nullable().optional(),
    useInitialLogo: z.boolean().optional(),
    emailHeaderColor: hexColor.optional(),
    displayName: z.string().max(120).nullable().optional(),
    customCss: z.string().max(8000).nullable().optional(),
  })
  .strict();

export const communicationSettingsSchema = z
  .object({
    workspaceNotifications: z.boolean().optional(),
    emailDigest: z.enum(['immediate', 'daily', 'weekly']).optional(),
    digestHourUtc: z.number().int().min(0).max(23).optional(),
    replyToEmail: z.string().email().nullable().optional(),
    smtp: z
      .object({
        enabled: z.boolean().optional(),
        host: z.string().max(255).nullable().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        username: z.string().max(255).nullable().optional(),
        fromName: z.string().max(120).nullable().optional(),
        fromEmail: z.string().email().nullable().optional(),
        useTls: z.boolean().optional(),
      })
      .optional(),
    notificationRules: z
      .array(
        z.object({
          event: notificationEvent,
          channels: z.array(notificationChannel).min(1),
          enabled: z.boolean(),
        }),
      )
      .optional(),
    slack: z
      .object({
        enabled: z.boolean().optional(),
        webhookUrl: z.string().url().nullable().optional(),
        defaultChannel: z.string().max(80).nullable().optional(),
        notifyOn: z.array(notificationEvent).optional(),
      })
      .optional(),
    teams: z
      .object({
        enabled: z.boolean().optional(),
        webhookUrl: z.string().url().nullable().optional(),
      })
      .optional(),
    calendar: z
      .object({
        provider: z.enum(['none', 'google', 'microsoft']).optional(),
        syncEnabled: z.boolean().optional(),
        syncDirection: z.enum(['one_way', 'two_way']).optional(),
        busyBlockEnabled: z.boolean().optional(),
      })
      .optional(),
  })
  .strict();

export const securitySettingsSchema = z
  .object({
    allowPasswordLogin: z.boolean().optional(),
    requireMfa: z.boolean().optional(),
    requireMfaForAdmins: z.boolean().optional(),
    passwordPolicy: z
      .object({
        minLength: z.number().int().min(8).max(128).optional(),
        requireUppercase: z.boolean().optional(),
        requireLowercase: z.boolean().optional(),
        requireNumber: z.boolean().optional(),
        requireSymbol: z.boolean().optional(),
        maxAgeDays: z.number().int().min(30).max(365).nullable().optional(),
        preventReuseCount: z.number().int().min(0).max(24).optional(),
      })
      .optional(),
    sessionPolicy: z
      .object({
        idleTimeoutMinutes: z.number().int().min(15).max(10_080).optional(),
        absoluteTimeoutHours: z.number().int().min(1).max(8760).optional(),
        maxConcurrentSessions: z.number().int().min(1).max(50).optional(),
        rememberDeviceDays: z.number().int().min(1).max(365).optional(),
      })
      .optional(),
    ipAllowlist: z.array(z.string().max(64)).max(200).optional(),
    emailDomainAllowlist: z.array(z.string().max(255)).max(200).optional(),
    saml: z
      .object({
        enabled: z.boolean().optional(),
        entityId: z.string().max(512).nullable().optional(),
        ssoUrl: z.string().url().nullable().optional(),
        certificate: z.string().max(12000).nullable().optional(),
        enforceDomains: z.array(z.string().max(255)).max(100).optional(),
        jitProvisioning: z.boolean().optional(),
      })
      .optional(),
    oidc: z
      .object({
        enabled: z.boolean().optional(),
        issuer: z.string().url().nullable().optional(),
        clientId: z.string().max(255).nullable().optional(),
        scopes: z.array(z.string().max(64)).max(20).optional(),
        enforceDomains: z.array(z.string().max(255)).max(100).optional(),
        jitProvisioning: z.boolean().optional(),
      })
      .optional(),
  })
  .strict();

export const billingSettingsSchema = z
  .object({
    planId: z.string().max(40).optional(),
    planName: z.string().max(80).optional(),
    seatsIncluded: z.number().int().min(1).max(100_000).optional(),
    seatsPurchased: z.number().int().min(1).max(100_000).optional(),
    billingEmail: z.string().email().nullable().optional(),
    taxId: z.string().max(64).nullable().optional(),
    poNumber: z.string().max(64).nullable().optional(),
    renewalDate: z.string().datetime().nullable().optional(),
    overageAllowed: z.boolean().optional(),
    address: z
      .object({
        line1: z.string().max(255).nullable().optional(),
        line2: z.string().max(255).nullable().optional(),
        city: z.string().max(120).nullable().optional(),
        region: z.string().max(120).nullable().optional(),
        postalCode: z.string().max(32).nullable().optional(),
        country: z.string().max(2).nullable().optional(),
      })
      .optional(),
  })
  .strict();

export const dataSettingsSchema = z
  .object({
    retention: z
      .object({
        auditLogsDays: z.number().int().min(30).max(3650).optional(),
        deletedRecordsDays: z.number().int().min(7).max(3650).optional(),
        exportFilesDays: z.number().int().min(1).max(365).optional(),
        legalHold: z.boolean().optional(),
        legalHoldReason: z.string().max(500).nullable().optional(),
      })
      .optional(),
    allowMemberExport: z.boolean().optional(),
    allowAdminBulkExport: z.boolean().optional(),
    privacyContactEmail: z.string().email().nullable().optional(),
    dpaSignedAt: z.string().datetime().nullable().optional(),
    analyticsEnabled: z.boolean().optional(),
    cookieConsentRequired: z.boolean().optional(),
    defaultExportFormat: z.enum(['json', 'csv']).optional(),
  })
  .strict();

export const customizationSettingsSchema = z
  .object({
    customFieldsEnabled: z.boolean().optional(),
    labelsEnabled: z.boolean().optional(),
    workflowAutomationEnabled: z.boolean().optional(),
    workflowRules: z
      .array(
        z.object({
          fromStatus: z.string().min(1).max(80),
          toStatus: z.string().min(1).max(80),
          requireAssignee: z.boolean(),
          requireComment: z.boolean(),
        }),
      )
      .max(100)
      .optional(),
    defaultTaskPriority: z.string().max(80).nullable().optional(),
    numberingPrefix: z.string().max(20).nullable().optional(),
  })
  .strict();

export const settingsSectionParamSchema = z.enum(SETTINGS_SECTIONS);

export const settingsSectionBodySchemas = {
  branding: brandingSettingsSchema,
  communication: communicationSettingsSchema,
  security: securitySettingsSchema,
  billing: billingSettingsSchema,
  data: dataSettingsSchema,
  customization: customizationSettingsSchema,
} as const;

export const exportJobCreateSchema = z.object({
  scope: z.enum(['full', 'projects', 'people', 'settings']),
});

export const apiKeyCreateSchema = z.object({
  name: z.string().min(1).max(120),
  scopes: z.array(z.string().max(64)).min(1).max(20),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

export const customFieldCreateSchema = z.object({
  entity: z.enum(['task', 'project', 'employee']),
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/),
  label: z.string().min(1).max(120),
  fieldType: z.enum(['text', 'number', 'date', 'select', 'boolean', 'url']),
  required: z.boolean().optional(),
  options: z.array(z.string().max(120)).max(50).optional(),
  position: z.number().int().min(0).max(10_000).optional(),
});

export const customFieldPatchSchema = customFieldCreateSchema
  .partial()
  .omit({ entity: true, key: true });

export const testSlackSchema = z.object({
  message: z.string().min(1).max(500).optional(),
});
