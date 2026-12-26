export type NotificationChannel = 'in_app' | 'email' | 'slack';

export type NotificationEventKey =
  | 'task_assigned'
  | 'task_commented'
  | 'project_invite'
  | 'mention'
  | 'leave_request'
  | 'document_shared'
  | 'security_alert';

export type NotificationRule = {
  event: NotificationEventKey;
  channels: NotificationChannel[];
  enabled: boolean;
};

export type SmtpOverride = {
  enabled: boolean;
  host: string | null;
  port: number;
  username: string | null;
  fromName: string | null;
  fromEmail: string | null;
  useTls: boolean;
};

export type SlackIntegration = {
  enabled: boolean;
  webhookUrl: string | null;
  defaultChannel: string | null;
  notifyOn: NotificationEventKey[];
  lastTestAt: string | null;
  lastTestOk: boolean | null;
};

export type TeamsIntegration = {
  enabled: boolean;
  webhookUrl: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
};

export type CalendarIntegration = {
  provider: 'none' | 'google' | 'microsoft';
  syncEnabled: boolean;
  syncDirection: 'one_way' | 'two_way';
  busyBlockEnabled: boolean;
};

export type PasswordPolicy = {
  minLength: number;
  requireUppercase: boolean;
  requireLowercase: boolean;
  requireNumber: boolean;
  requireSymbol: boolean;
  maxAgeDays: number | null;
  preventReuseCount: number;
};

export type SamlConfig = {
  enabled: boolean;
  entityId: string | null;
  ssoUrl: string | null;
  certificate: string | null;
  enforceDomains: string[];
  jitProvisioning: boolean;
};

export type OidcConfig = {
  enabled: boolean;
  issuer: string | null;
  clientId: string | null;
  scopes: string[];
  enforceDomains: string[];
  jitProvisioning: boolean;
};

export type SessionPolicy = {
  idleTimeoutMinutes: number;
  absoluteTimeoutHours: number;
  maxConcurrentSessions: number;
  rememberDeviceDays: number;
};

export type BillingAddress = {
  line1: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
};

export type RetentionPolicy = {
  auditLogsDays: number;
  deletedRecordsDays: number;
  exportFilesDays: number;
  legalHold: boolean;
  legalHoldReason: string | null;
};

export type CustomFieldEntity = 'task' | 'project' | 'employee';

export type CustomFieldType = 'text' | 'number' | 'date' | 'select' | 'boolean' | 'url';

export type WorkflowTransitionRule = {
  fromStatus: string;
  toStatus: string;
  requireAssignee: boolean;
  requireComment: boolean;
};

export type SettingsProfile = {
  branding: {
    accentColor: string;
    primaryColor: string;
    secondaryColor: string;
    logoUrl: string | null;
    faviconUrl: string | null;
    useInitialLogo: boolean;
    emailHeaderColor: string;
    displayName: string | null;
    customCss: string | null;
  };
  communication: {
    workspaceNotifications: boolean;
    emailDigest: 'immediate' | 'daily' | 'weekly';
    digestHourUtc: number;
    replyToEmail: string | null;
    smtp: SmtpOverride;
    notificationRules: NotificationRule[];
    slack: SlackIntegration;
    teams: TeamsIntegration;
    calendar: CalendarIntegration;
  };
  security: {
    allowPasswordLogin: boolean;
    requireMfa: boolean;
    requireMfaForAdmins: boolean;
    passwordPolicy: PasswordPolicy;
    sessionPolicy: SessionPolicy;
    ipAllowlist: string[];
    emailDomainAllowlist: string[];
    saml: SamlConfig;
    oidc: OidcConfig;
  };
  billing: {
    planId: string;
    planName: string;
    seatsIncluded: number;
    seatsPurchased: number;
    billingEmail: string | null;
    taxId: string | null;
    poNumber: string | null;
    renewalDate: string | null;
    address: BillingAddress;
    overageAllowed: boolean;
  };
  data: {
    retention: RetentionPolicy;
    allowMemberExport: boolean;
    allowAdminBulkExport: boolean;
    privacyContactEmail: string | null;
    dpaSignedAt: string | null;
    analyticsEnabled: boolean;
    cookieConsentRequired: boolean;
    defaultExportFormat: 'json' | 'csv';
  };
  customization: {
    customFieldsEnabled: boolean;
    labelsEnabled: boolean;
    workflowAutomationEnabled: boolean;
    workflowRules: WorkflowTransitionRule[];
    defaultTaskPriority: string | null;
    numberingPrefix: string | null;
  };
};

const DEFAULT_NOTIFICATION_RULES: NotificationRule[] = [
  { event: 'task_assigned', channels: ['in_app', 'email'], enabled: true },
  { event: 'task_commented', channels: ['in_app', 'email'], enabled: true },
  { event: 'project_invite', channels: ['email'], enabled: true },
  { event: 'mention', channels: ['in_app', 'email', 'slack'], enabled: true },
  { event: 'leave_request', channels: ['in_app', 'email'], enabled: true },
  { event: 'document_shared', channels: ['in_app'], enabled: true },
  { event: 'security_alert', channels: ['email', 'slack'], enabled: true },
];

export const DEFAULT_SETTINGS_PROFILE: SettingsProfile = {
  branding: {
    accentColor: '#7C3AED',
    primaryColor: '#7C3AED',
    secondaryColor: '#22D3EE',
    logoUrl: null,
    faviconUrl: null,
    useInitialLogo: true,
    emailHeaderColor: '#7C3AED',
    displayName: null,
    customCss: null,
  },
  communication: {
    workspaceNotifications: true,
    emailDigest: 'immediate',
    digestHourUtc: 8,
    replyToEmail: null,
    smtp: {
      enabled: false,
      host: null,
      port: 587,
      username: null,
      fromName: null,
      fromEmail: null,
      useTls: true,
    },
    notificationRules: DEFAULT_NOTIFICATION_RULES,
    slack: {
      enabled: false,
      webhookUrl: null,
      defaultChannel: null,
      notifyOn: ['mention', 'security_alert'],
      lastTestAt: null,
      lastTestOk: null,
    },
    teams: {
      enabled: false,
      webhookUrl: null,
      lastTestAt: null,
      lastTestOk: null,
    },
    calendar: {
      provider: 'none',
      syncEnabled: false,
      syncDirection: 'one_way',
      busyBlockEnabled: true,
    },
  },
  security: {
    allowPasswordLogin: true,
    requireMfa: false,
    requireMfaForAdmins: false,
    passwordPolicy: {
      minLength: 10,
      requireUppercase: true,
      requireLowercase: true,
      requireNumber: true,
      requireSymbol: false,
      maxAgeDays: null,
      preventReuseCount: 5,
    },
    sessionPolicy: {
      idleTimeoutMinutes: 480,
      absoluteTimeoutHours: 720,
      maxConcurrentSessions: 10,
      rememberDeviceDays: 30,
    },
    ipAllowlist: [],
    emailDomainAllowlist: [],
    saml: {
      enabled: false,
      entityId: null,
      ssoUrl: null,
      certificate: null,
      enforceDomains: [],
      jitProvisioning: true,
    },
    oidc: {
      enabled: false,
      issuer: null,
      clientId: null,
      scopes: ['openid', 'profile', 'email'],
      jitProvisioning: false,
      enforceDomains: [],
    },
  },
  billing: {
    planId: 'business',
    planName: 'Business',
    seatsIncluded: 25,
    seatsPurchased: 25,
    billingEmail: null,
    taxId: null,
    poNumber: null,
    renewalDate: null,
    address: {
      line1: null,
      line2: null,
      city: null,
      region: null,
      postalCode: null,
      country: null,
    },
    overageAllowed: false,
  },
  data: {
    retention: {
      auditLogsDays: 365,
      deletedRecordsDays: 90,
      exportFilesDays: 30,
      legalHold: false,
      legalHoldReason: null,
    },
    allowMemberExport: false,
    allowAdminBulkExport: true,
    privacyContactEmail: null,
    dpaSignedAt: null,
    analyticsEnabled: true,
    cookieConsentRequired: true,
    defaultExportFormat: 'json',
  },
  customization: {
    customFieldsEnabled: true,
    labelsEnabled: true,
    workflowAutomationEnabled: true,
    workflowRules: [],
    defaultTaskPriority: null,
    numberingPrefix: null,
  },
};

export type SettingsSection = keyof SettingsProfile;

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  'branding',
  'communication',
  'security',
  'billing',
  'data',
  'customization',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) {
    return base;
  }

  if (Array.isArray(base)) {
    return (patch as T) ?? base;
  }

  if (!isPlainObject(base)) {
    return base;
  }

  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      out[key] = deepMerge(current, value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

export function mergeSettingsProfile(raw: unknown): SettingsProfile {
  const base = structuredClone(DEFAULT_SETTINGS_PROFILE);
  if (!isPlainObject(raw)) {
    return base;
  }

  for (const section of SETTINGS_SECTIONS) {
    const patch = raw[section];
    if (patch !== undefined) {
      const merged = deepMerge(base[section], patch);
      switch (section) {
        case 'branding':
          base.branding = merged as SettingsProfile['branding'];
          break;
        case 'communication':
          base.communication = merged as SettingsProfile['communication'];
          break;
        case 'security':
          base.security = merged as SettingsProfile['security'];
          break;
        case 'billing':
          base.billing = merged as SettingsProfile['billing'];
          break;
        case 'data':
          base.data = merged as SettingsProfile['data'];
          break;
        case 'customization':
          base.customization = merged as SettingsProfile['customization'];
          break;
      }
    }
  }

  if (base.communication.notificationRules.length === 0) {
    base.communication.notificationRules = DEFAULT_NOTIFICATION_RULES;
  }

  normalizeLegacyProfile(raw, base);

  return base;
}

/** Maps older flat JSON shapes into the current nested profile. */
function normalizeLegacyProfile(raw: unknown, profile: SettingsProfile): void {
  if (!isPlainObject(raw)) return;

  const comm = raw.communication;
  if (isPlainObject(comm)) {
    if (typeof comm.slackConnected === 'boolean' && comm.slack === undefined) {
      profile.communication.slack.enabled = comm.slackConnected;
    }
    if (typeof comm.slackWebhookUrl === 'string' && comm.slack === undefined) {
      profile.communication.slack.webhookUrl = comm.slackWebhookUrl;
    }
    if (typeof comm.calendarSyncEnabled === 'boolean' && comm.calendar === undefined) {
      profile.communication.calendar.syncEnabled = comm.calendarSyncEnabled;
    }
  }

  const sec = raw.security;
  if (isPlainObject(sec)) {
    if (typeof sec.ssoEnabled === 'boolean') {
      profile.security.saml.enabled = sec.ssoEnabled;
    }
    if (typeof sec.ssoProvider === 'string') {
      profile.security.saml.entityId = sec.ssoProvider;
    }
    if (typeof sec.sessionIdleMinutes === 'number') {
      profile.security.sessionPolicy.idleTimeoutMinutes = sec.sessionIdleMinutes;
    }
  }

  const data = raw.data;
  if (isPlainObject(data) && typeof data.retentionDays === 'number') {
    profile.data.retention.auditLogsDays = data.retentionDays;
  }
}

export type WorkspaceUsageSummary = {
  members: number;
  guests: number;
  projects: number;
  tasks: number;
  documents: number;
  storageBytesEstimate: number;
  seatsUsed: number;
  seatsLimit: number;
};

export type ExportJobScope = 'full' | 'projects' | 'people' | 'settings';

export type ExportJobStatus = 'queued' | 'running' | 'completed' | 'failed';

export type WorkspaceExportJob = {
  id: string;
  workspaceId: string;
  scope: ExportJobScope;
  status: ExportJobStatus;
  requestedBy: string;
  error: string | null;
  rowCount: number | null;
  createdAt: string;
  completedAt: string | null;
};

export type WorkspaceApiKey = {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  revokedAt: string | null;
};

export type WorkspaceCustomField = {
  id: string;
  workspaceId: string;
  entity: CustomFieldEntity;
  key: string;
  label: string;
  fieldType: CustomFieldType;
  required: boolean;
  options: string[];
  position: number;
  createdAt: string;
};
