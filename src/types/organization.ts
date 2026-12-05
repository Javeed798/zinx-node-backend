export const ORGANIZATION_TYPES = [
  'company',
  'agency',
  'nonprofit',
  'freelance',
  'other',
] as const;

export type OrganizationType = (typeof ORGANIZATION_TYPES)[number];

export type OnboardingStep = 'organization' | 'workspace' | 'complete';
