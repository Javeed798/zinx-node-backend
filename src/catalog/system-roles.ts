import { AccessLevel } from '../rbac/access-level.js';

export interface RoleGrantBand {
  readonly prefixes: readonly string[] | 'all';
  readonly level: number;
  readonly denyPrefixes?: readonly string[];
}

export interface SystemRoleDefinition {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  /** Single band — used when grantBands is omitted. */
  readonly grantPrefixes: readonly string[] | 'all';
  readonly grantLevel: number;
  readonly grantBands?: readonly RoleGrantBand[];
  /** Slugs denied for every band on this role (platform admin, etc.). */
  readonly denyPrefixes?: readonly string[];
}

export const ORG_ADMIN_SLUGS = new Set(['owner', 'admin']);
export const INVITE_CAPABLE_SLUGS = new Set(['owner', 'admin', 'manager']);

const PLATFORM_DENY = [
  'platform',
  'settings',
  'workspaces',
  'rbac',
] as const;

export const SYSTEM_ROLE_CATALOG: readonly SystemRoleDefinition[] = [
  {
    slug: 'owner',
    name: 'Owner',
    description: 'Organization owner with every room and every seat',
    grantPrefixes: 'all',
    grantLevel: AccessLevel.ALL,
  },
  {
    slug: 'admin',
    name: 'Admin',
    description: 'Full access to every module in the organization',
    grantPrefixes: 'all',
    grantLevel: AccessLevel.ALL,
  },
  {
    slug: 'manager',
    name: 'Manager',
    description: 'Team lead — work and people operations, not platform admin',
    grantPrefixes: 'all',
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      {
        prefixes: ['work', 'insights'],
        level: AccessLevel.UPDATE,
        denyPrefixes: ['work.invitations'],
      },
      { prefixes: ['crm', 'service'], level: AccessLevel.READ },
      {
        prefixes: [
          'people.directory',
          'people.self',
          'people.hr',
          'people.time',
          'people.leave-group',
          'people.holiday-group',
          'people.performance',
          'people.records',
          'people.operations',
          'people.analytics',
          'people.recruit',
          'people.expenses-group',
        ],
        level: AccessLevel.UPDATE,
      },
      {
        prefixes: [
          'people.compensation-group',
          'people.payroll-group',
          'people.benefits-group',
          'people.planning',
          'people.compliance',
          'people.learning',
          'people.assets',
          'people.engagement',
        ],
        level: AccessLevel.READ,
      },
    ],
  },
  {
    slug: 'member',
    name: 'Employee',
    description: 'Individual contributor — work collaboration and employee self-service',
    grantPrefixes: ['work'],
    grantLevel: AccessLevel.READ,
    denyPrefixes: [...PLATFORM_DENY, 'crm', 'service', 'finance', 'insights'],
    grantBands: [
      {
        prefixes: ['work'],
        level: AccessLevel.WRITE,
        denyPrefixes: ['work.invitations'],
      },
      {
        prefixes: [
          'people.ess',
          'people.my-profile',
          'people.my-onboarding',
          'people.my-offboarding',
          'people.leave',
          'people.attendance',
          'people.timesheets',
          'people.expenses',
          'people.documents',
          'people.requests',
          'people.reviews',
          'people.goals',
          'people.feedback',
        ],
        level: AccessLevel.WRITE,
      },
      {
        prefixes: [
          'people.announcements',
          'people.notifications',
          'people.payroll',
          'people.holidays',
          'people.policies',
          'people.learning-home',
        ],
        level: AccessLevel.READ,
      },
    ],
  },
  {
    slug: 'guest',
    name: 'Guest',
    description: 'View-only visitor in Work',
    grantPrefixes: ['work'],
    grantLevel: AccessLevel.READ,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      {
        prefixes: ['work'],
        level: AccessLevel.READ,
        denyPrefixes: ['work.invitations'],
      },
    ],
  },
  {
    slug: 'finance',
    name: 'Finance',
    description: 'Books, invoices, and expenses',
    grantPrefixes: ['finance', 'insights'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
  },
  {
    slug: 'sales',
    name: 'Sales',
    description: 'Pipeline, deals, and customer rooms',
    grantPrefixes: ['crm', 'work'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['crm', 'work'], level: AccessLevel.UPDATE, denyPrefixes: ['work.invitations'] },
    ],
  },
  {
    slug: 'support',
    name: 'Support',
    description: 'Service desk and inbox',
    grantPrefixes: ['service', 'crm'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
  },
  {
    slug: 'people',
    name: 'People',
    description: 'HR, directory, and recruiting',
    grantPrefixes: ['people'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
  },
  {
    slug: 'analyst',
    name: 'Analyst',
    description: 'Dashboards, goals, and the numbers',
    grantPrefixes: ['insights'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
  },
];

export const SYSTEM_ROLE_SLUGS = new Set(
  SYSTEM_ROLE_CATALOG.map((role) => role.slug),
);

export function slugMatchesPrefixes(
  slug: string,
  prefixes: readonly string[] | 'all',
): boolean {
  if (prefixes === 'all') {
    return true;
  }

  return prefixes.some(
    (prefix) => slug === prefix || slug.startsWith(`${prefix}.`),
  );
}

function isDenied(slug: string, denyPrefixes: readonly string[]): boolean {
  return denyPrefixes.some(
    (prefix) => slug === prefix || slug.startsWith(`${prefix}.`),
  );
}

function bandsFor(definition: SystemRoleDefinition): readonly RoleGrantBand[] {
  if (definition.grantBands !== undefined && definition.grantBands.length > 0) {
    return definition.grantBands;
  }

  return [
    {
      prefixes: definition.grantPrefixes,
      level: definition.grantLevel,
    },
  ];
}

/** Highest matching band level, or null when the slug is out of scope for this role. */
export function effectiveGrantLevel(
  slug: string,
  definition: SystemRoleDefinition,
): number | null {
  const roleDeny = definition.denyPrefixes ?? [];
  if (isDenied(slug, roleDeny)) {
    return null;
  }

  let matched = false;
  let max = 0;

  for (const band of bandsFor(definition)) {
    const deny = [...roleDeny, ...(band.denyPrefixes ?? [])];
    if (isDenied(slug, deny)) {
      continue;
    }
    if (!slugMatchesPrefixes(slug, band.prefixes)) {
      continue;
    }
    matched = true;
    max = Math.max(max, band.level);
  }

  return matched ? max : null;
}
