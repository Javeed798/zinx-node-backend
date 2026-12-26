import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type BlindRevealAt = 'screen' | 'interview' | 'offer';

/** Workspace switches for the recruiting programs (`ats_workspace_settings.programs`). */
export type ProgramSettings = {
  requisitions: {
    /** Jobs can only be published against an approved requisition. */
    requireApproved: boolean;
    /** Default approval chain (user ids, in order) used when a requisition names none. */
    approverIds: string[];
  };
  referrals: {
    bonusAmount: number | null;
    bonusCurrency: string;
    /** Days a referred hire must stay before the bonus becomes eligible. */
    eligibleAfterDays: number;
    /** A referral owns the candidate for this long; later referrals of the same person are duplicates. */
    ownershipDays: number;
  };
  blind: {
    enabled: boolean;
    /** Identity is shown to the hiring team once the application reaches this point. */
    revealAt: BlindRevealAt;
    hideEducation: boolean;
    /** Recruiters normally see identity (they run the process); turn on to blind them too. */
    includeRecruiters: boolean;
  };
  surveys: {
    /** Smallest group shown in survey reports, so a single answer cannot be traced back. */
    minResponses: number;
  };
  diversity: {
    /** Offer the voluntary self-identification form after applying. */
    enabled: boolean;
    /** Smallest group shown in reports (k-anonymity). */
    minGroupSize: number;
    intro: string | null;
  };
  tracking: {
    /** Open pixel and click redirects in candidate email. */
    emailEngagement: boolean;
    /** Anonymous careers-site counters (views, apply starts). */
    careersAnalytics: boolean;
  };
};

export const PROGRAM_DEFAULTS: ProgramSettings = {
  requisitions: { requireApproved: false, approverIds: [] },
  referrals: { bonusAmount: null, bonusCurrency: 'USD', eligibleAfterDays: 90, ownershipDays: 180 },
  blind: { enabled: false, revealAt: 'interview', hideEducation: true, includeRecruiters: false },
  surveys: { minResponses: 3 },
  diversity: { enabled: false, minGroupSize: 5, intro: null },
  tracking: { emailEngagement: true, careersAnalytics: true },
};

export type ProgramSettingsPatch = { [K in keyof ProgramSettings]?: Partial<ProgramSettings[K]> };

export function mergePrograms(stored: unknown, patch: ProgramSettingsPatch = {}): ProgramSettings {
  const base = (stored && typeof stored === 'object' ? stored : {}) as ProgramSettingsPatch;
  const out = {} as Record<keyof ProgramSettings, unknown>;
  for (const key of Object.keys(PROGRAM_DEFAULTS) as (keyof ProgramSettings)[]) {
    out[key] = { ...PROGRAM_DEFAULTS[key], ...(base[key] ?? {}), ...(patch[key] ?? {}) };
  }
  return out as ProgramSettings;
}

export async function loadPrograms(tx: SqlExecutor, workspaceId: string): Promise<ProgramSettings> {
  const [row] = await tx.query<{ programs: unknown }>(`SELECT programs FROM ats_workspace_settings WHERE workspace_id = $1`, [workspaceId]);
  return mergePrograms(row?.programs);
}

export async function savePrograms(tx: SqlExecutor, workspaceId: string, next: ProgramSettings, userId: string): Promise<void> {
  await tx.query(
    `INSERT INTO ats_workspace_settings (workspace_id, programs, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (workspace_id) DO UPDATE SET programs = $2::jsonb, updated_by = $3, updated_at = now()`,
    [workspaceId, JSON.stringify(next), userId],
  );
}
