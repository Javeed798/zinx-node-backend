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

/** HR-suite modules a manager uses for themselves and their direct reports (not as HR). */
const MANAGER_HR_SUITE_WRITE = [
  'people.change-requests',
  'people.preboarding',
  'people.buddies',
  'people.exit-interviews',
  'people.one-on-ones',
  'people.recognition',
  'people.skills',
  'people.travel',
  'people.loans',
  'people.cases',
] as const;
const MANAGER_HR_SUITE_READ = ['people.custom-fields', 'people.succession', 'people.settlements', 'people.letters', 'people.payslips'] as const;
/** Inside UPDATE groups, these would otherwise make a manager HR for the whole workspace. */
const MANAGER_HR_SUITE_LIMITED = [...MANAGER_HR_SUITE_WRITE, ...MANAGER_HR_SUITE_READ, 'people.bulk-updates', 'people.audit'] as const;

/** Employee self-service in the HR suite. */
const EMPLOYEE_HR_SUITE_WRITE = [
  'people.change-requests',
  'people.exit-interviews',
  'people.one-on-ones',
  'people.recognition',
  'people.skills',
  'people.loans',
  'people.travel',
  'people.cases',
  'people.buddies',
] as const;
const EMPLOYEE_HR_SUITE_READ = ['people.celebrations', 'people.search', 'people.payslips', 'people.preboarding', 'people.letters', 'people.settlements'] as const;

const SUPPLY_SELF = ['people.my-resources', 'supply.approvals', 'supply.dashboard', 'supply.scanner'] as const;

/** Supply Chain specialists. Vendors are not roles: they sign in to the isolated vendor portal. */
const SUPPLY_ROLES: readonly SystemRoleDefinition[] = [
  {
    slug: 'procurement-head',
    name: 'Procurement Head',
    description: 'Owns sourcing, vendors, contracts and purchase approvals',
    grantPrefixes: ['supply'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      {
        prefixes: ['supply.procurement', 'supply.partners', 'supply.home', 'supply.cap.vendor-approve', 'supply.cap.cost-view'],
        level: AccessLevel.DELETE,
      },
      { prefixes: ['supply.planning', 'supply.sourcing'], level: AccessLevel.DELETE },
      { prefixes: ['supply.inventory', 'supply.warehouse', 'supply.spend', 'supply.asset-mgmt', 'supply.logistics'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'procurement-officer',
    name: 'Procurement Officer',
    description: 'Runs requisitions, RFQs, quotations and purchase orders',
    grantPrefixes: ['supply.procurement'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['supply.procurement', 'supply.partners'], level: AccessLevel.UPDATE, denyPrefixes: ['supply.cap'] },
      { prefixes: ['supply.sourcing'], level: AccessLevel.UPDATE },
      { prefixes: ['supply.inventory', 'supply.warehouses', 'supply.budgets', 'supply.analytics', 'supply.planning', 'supply.shipments'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'inventory-manager',
    name: 'Inventory Manager',
    description: 'Catalog, stock levels, adjustments, counts and reorder planning',
    grantPrefixes: ['supply.inventory'],
    grantLevel: AccessLevel.DELETE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['supply.inventory', 'supply.cap.stock-post', 'supply.cap.cost-view', 'supply.planning'], level: AccessLevel.DELETE },
      { prefixes: ['manufacturing.planning'], level: AccessLevel.UPDATE },
      { prefixes: ['manufacturing.dashboard', 'manufacturing.orders', 'manufacturing.boms'], level: AccessLevel.READ },
      { prefixes: ['sales.deliveries', 'sales.returns'], level: AccessLevel.UPDATE },
      { prefixes: ['sales.dashboard', 'sales.orders'], level: AccessLevel.READ },
      { prefixes: ['supply.warehouse', 'supply.receiving', 'supply.returns', 'supply.logistics'], level: AccessLevel.UPDATE },
      { prefixes: ['supply.requisitions', 'supply.purchase-orders', 'supply.analytics', 'supply.automation', 'supply.sourcing'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'warehouse-manager',
    name: 'Warehouse Manager',
    description: 'Warehouses, bins, receiving, transfers, picking and dispatch',
    grantPrefixes: ['supply.warehouse'],
    grantLevel: AccessLevel.DELETE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['supply.warehouse', 'supply.receiving', 'supply.returns', 'supply.counts', 'supply.cycle-counting'], level: AccessLevel.DELETE },
      { prefixes: ['supply.stock', 'supply.adjustments', 'supply.reservations', 'supply.cap.stock-post', 'supply.shipments', 'supply.kits'], level: AccessLevel.UPDATE },
      { prefixes: ['supply.stock-card', 'supply.stock-health', 'supply.units-variants'], level: AccessLevel.READ },
      { prefixes: ['supply.items', 'supply.purchase-orders', 'supply.analytics', 'supply.planning'], level: AccessLevel.READ },
      { prefixes: ['sales.deliveries'], level: AccessLevel.UPDATE },
      { prefixes: ['sales.returns'], level: AccessLevel.WRITE },
      { prefixes: ['sales.orders'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'warehouse-operator',
    name: 'Warehouse Operator',
    description: 'Receives goods, puts away, picks, packs and counts stock',
    grantPrefixes: ['supply.warehouse'],
    grantLevel: AccessLevel.WRITE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['supply.receiving', 'supply.fulfillment', 'supply.transfers', 'supply.counts', 'supply.shipments', 'supply.warehouse-tasks'], level: AccessLevel.WRITE },
      { prefixes: ['supply.items', 'supply.stock', 'supply.warehouses', 'supply.purchase-orders', 'supply.putaway', 'supply.stock-card', 'supply.kits', 'supply.cross-dock'], level: AccessLevel.READ },
      { prefixes: ['sales.deliveries'], level: AccessLevel.WRITE },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'asset-manager',
    name: 'Asset Manager',
    description: 'Asset register, assignments, maintenance, audits and disposal',
    grantPrefixes: ['supply.asset-mgmt'],
    grantLevel: AccessLevel.DELETE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['supply.asset-mgmt', 'supply.cap.asset-dispose'], level: AccessLevel.DELETE },
      { prefixes: ['supply.contracts', 'supply.requisitions'], level: AccessLevel.WRITE },
      { prefixes: ['supply.items', 'supply.stock', 'supply.vendors', 'supply.analytics'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'it-admin',
    name: 'IT Admin',
    description: 'IT assets, device assignment, software licenses and recovery at exit',
    grantPrefixes: ['supply.asset-mgmt'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['supply.assets', 'supply.licenses', 'supply.maintenance'], level: AccessLevel.UPDATE },
      { prefixes: ['supply.requisitions'], level: AccessLevel.WRITE },
      { prefixes: ['supply.items', 'supply.stock', 'supply.vendors', 'supply.contracts'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'finance-manager',
    name: 'Finance Manager',
    description: 'Budgets, invoice matching, payment release and spend controls',
    grantPrefixes: ['supply.spend'],
    grantLevel: AccessLevel.DELETE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      {
        prefixes: ['supply.spend', 'supply.cap.payments', 'supply.cap.match-override', 'supply.cap.cost-view'],
        level: AccessLevel.DELETE,
      },
      { prefixes: ['supply.landed-costs'], level: AccessLevel.DELETE },
      { prefixes: ['supply.contracts', 'supply.analytics'], level: AccessLevel.UPDATE },
      { prefixes: ['supply.purchase-orders', 'supply.receiving', 'supply.vendors', 'supply.stock', 'supply.assets', 'supply.sourcing', 'supply.shipments'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
      { prefixes: ['finance'], level: AccessLevel.UPDATE },
      { prefixes: ['sales.invoices', 'sales.payments', 'sales.credit-notes', 'sales.customers', 'sales.subscriptions', 'sales.commissions'], level: AccessLevel.DELETE },
      { prefixes: ['sales.dashboard', 'sales.orders', 'sales.deliveries', 'sales.returns', 'sales.pricing'], level: AccessLevel.READ },
      { prefixes: ['insights'], level: AccessLevel.READ },
      { prefixes: ['work.project-accounting'], level: AccessLevel.DELETE },
    ],
  },
  {
    slug: 'finance-officer',
    name: 'Finance Officer',
    description: 'Captures vendor invoices, runs three-way match and records payments',
    grantPrefixes: ['supply.invoices', 'supply.payment-runs', 'supply.unbilled'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['supply.invoices', 'supply.payment-runs', 'supply.cap.payments', 'supply.cap.cost-view', 'supply.landed-costs'], level: AccessLevel.UPDATE },
      { prefixes: ['supply.budgets', 'supply.unbilled', 'supply.purchase-orders', 'supply.receiving', 'supply.vendors'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
      { prefixes: ['finance.ledger', 'finance.banking'], level: AccessLevel.WRITE },
      { prefixes: ['finance'], level: AccessLevel.READ },
      { prefixes: ['sales.invoices', 'sales.payments', 'sales.credit-notes', 'sales.subscriptions'], level: AccessLevel.UPDATE },
      { prefixes: ['sales.dashboard', 'sales.orders', 'sales.deliveries', 'sales.returns', 'sales.customers', 'sales.commissions'], level: AccessLevel.READ },
    ],
  },
  {
    slug: 'sales-manager',
    name: 'Sales Manager',
    description: 'Owns order-to-cash: sales orders, deliveries, customer invoices and payments received',
    grantPrefixes: ['sales'],
    grantLevel: AccessLevel.DELETE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['sales'], level: AccessLevel.DELETE },
      { prefixes: ['crm'], level: AccessLevel.UPDATE },
      { prefixes: ['supply.items', 'supply.stock', 'supply.reservations', 'supply.cap.cost-view'], level: AccessLevel.READ },
      { prefixes: ['finance.invoices'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'production-manager',
    name: 'Production Manager',
    description: 'Engineering, production orders, planning, shop floor, scheduling, quality and performance',
    grantPrefixes: ['manufacturing'],
    grantLevel: AccessLevel.DELETE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['manufacturing'], level: AccessLevel.DELETE },
      { prefixes: ['supply.items', 'supply.stock', 'supply.requisitions', 'supply.cap.cost-view'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'production-operator',
    name: 'Production Operator',
    description: 'Works released production orders: issues material, logs operation time and reports output',
    grantPrefixes: ['manufacturing.orders'],
    grantLevel: AccessLevel.WRITE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['manufacturing.orders', 'manufacturing.shop-floor', 'manufacturing.quality-checks', 'manufacturing.ncr'], level: AccessLevel.WRITE },
      {
        prefixes: ['manufacturing.dashboard', 'manufacturing.boms', 'manufacturing.work-centers', 'manufacturing.schedule', 'manufacturing.downtime', 'manufacturing.traceability'],
        level: AccessLevel.READ,
      },
      { prefixes: ['supply.items', 'supply.stock'], level: AccessLevel.READ },
    ],
  },
  {
    slug: 'quality-inspector',
    name: 'Quality Inspector',
    description: 'Runs inspections, raises and dispositions non-conformances, traces lots',
    grantPrefixes: ['manufacturing.quality'],
    grantLevel: AccessLevel.DELETE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['manufacturing.quality'], level: AccessLevel.DELETE },
      { prefixes: ['manufacturing.change-orders', 'supply.supplier-quality'], level: AccessLevel.UPDATE },
      { prefixes: ['manufacturing.dashboard', 'manufacturing.orders', 'manufacturing.boms', 'manufacturing.insights', 'manufacturing.work-centers'], level: AccessLevel.READ },
      { prefixes: ['supply.items', 'supply.stock', 'supply.stock-card', 'supply.receiving'], level: AccessLevel.READ },
      { prefixes: [...SUPPLY_SELF], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'supply-auditor',
    name: 'Supply Auditor',
    description: 'Read-only view of stock, ledger, procurement, assets and spend for audits',
    grantPrefixes: ['supply'],
    grantLevel: AccessLevel.READ,
    denyPrefixes: [...PLATFORM_DENY, 'supply.cap.stock-post', 'supply.cap.payments', 'supply.cap.match-override', 'supply.cap.asset-dispose', 'supply.cap.vendor-approve'],
  },
];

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
      { prefixes: ['crm', 'sales', 'service', 'manufacturing', 'pos', 'store'], level: AccessLevel.READ },
      {
        prefixes: [
          'people.overview',
          'people.directory',
          'people.self',
          'people.hr',
          'people.time',
          'people.performance',
          'people.records',
          'people.recruit',
          'people.requests',
          'people.expenses',
          'people.travel',
          'people.workforce-analytics',
        ],
        level: AccessLevel.UPDATE,
        denyPrefixes: ['people.recruit.diversity', ...MANAGER_HR_SUITE_LIMITED],
      },
      // HR suite: managers act for their own reports and themselves, never as HR for everyone.
      { prefixes: [...MANAGER_HR_SUITE_WRITE], level: AccessLevel.WRITE },
      { prefixes: [...MANAGER_HR_SUITE_READ], level: AccessLevel.READ },
      {
        prefixes: [
          'people.compensation',
          'people.pay-grades',
          'people.payroll',
          'people.benefits',
          'people.planning',
          'people.compliance-home',
          'people.learning',
          'people.assets-home',
          'people.engagement-home',
        ],
        level: AccessLevel.READ,
      },
      // Department head: raises and tracks requisitions, sees stock and assets of their area.
      { prefixes: ['people.my-resources', 'supply.requisitions', 'supply.approvals'], level: AccessLevel.WRITE },
      {
        prefixes: ['supply.dashboard', 'supply.items', 'supply.stock', 'supply.assets', 'supply.budgets', 'supply.scanner'],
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
    denyPrefixes: [...PLATFORM_DENY, 'crm', 'sales', 'service', 'pos', 'store', 'finance', 'insights', 'manufacturing', 'work.project-accounting'],
    grantBands: [
      {
        prefixes: ['work'],
        level: AccessLevel.WRITE,
        denyPrefixes: ['work.invitations'],
      },
      {
        prefixes: [
          'people.ess',
          'people.approvals',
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
          'people.my-resources',
          'people.my-referrals',
          ...EMPLOYEE_HR_SUITE_WRITE,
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
          'people.interviews',
          ...EMPLOYEE_HR_SUITE_READ,
        ],
        level: AccessLevel.READ,
      },
    ],
  },
  {
    slug: 'guest',
    name: 'Guest',
    description: 'External collaborator on invited Work projects',
    grantPrefixes: ['work'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: [...PLATFORM_DENY, 'work.project-accounting', 'work.invitations', 'work.automations'],
    grantBands: [
      {
        prefixes: ['work'],
        level: AccessLevel.UPDATE,
        denyPrefixes: ['work.invitations', 'work.project-accounting', 'work.automations'],
      },
    ],
  },
  {
    slug: 'finance',
    name: 'Finance',
    description: 'Books, invoices, and expenses',
    grantPrefixes: ['finance', 'insights', 'supply.spend', 'supply.approvals', 'supply.cap.payments', 'sales.invoices', 'sales.payments', 'sales.credit-notes', 'sales.customers', 'sales.subscriptions', 'sales.commissions', 'work.project-accounting', 'service.billing'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
  },
  {
    slug: 'sales',
    name: 'Sales',
    description: 'Pipeline, deals, and customer rooms',
    grantPrefixes: ['crm', 'work'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: [...PLATFORM_DENY, 'work.project-accounting'],
    grantBands: [
      { prefixes: ['crm', 'work'], level: AccessLevel.UPDATE, denyPrefixes: ['work.invitations', 'crm.revenue.approvals'] },
      { prefixes: ['crm.revenue.approvals'], level: AccessLevel.READ },
      { prefixes: ['sales.dashboard', 'sales.orders', 'sales.invoices'], level: AccessLevel.UPDATE },
      { prefixes: ['sales.subscriptions'], level: AccessLevel.WRITE },
      { prefixes: ['sales.commissions'], level: AccessLevel.READ },
      { prefixes: ['sales.returns'], level: AccessLevel.WRITE },
      { prefixes: ['sales.deliveries', 'sales.payments', 'sales.customers', 'sales.pricing', 'sales.credit-notes'], level: AccessLevel.READ },
      { prefixes: ['supply.items', 'supply.stock'], level: AccessLevel.READ },
    ],
  },
  {
    slug: 'support',
    name: 'Support',
    description: 'Service desk and inbox',
    grantPrefixes: ['service', 'crm'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: [...PLATFORM_DENY, 'crm.revenue.approvals'],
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
    slug: 'recruiter',
    name: 'Recruiter',
    description: 'Runs job postings, candidate pipelines, scheduling, assessments and offers',
    grantPrefixes: ['people.recruit', 'people.jobs', 'people.candidates', 'people.interviews', 'people.offers'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      {
        prefixes: [
          'people.recruit.dashboard',
          'people.recruit.pipeline',
          'people.recruit.assessments',
          'people.jobs',
          'people.candidates',
          'people.interviews',
          'people.offers',
          'people.recruit.requisitions',
          'people.recruit.referrals',
          'people.recruit.talent',
        ],
        level: AccessLevel.UPDATE,
      },
      { prefixes: ['people.recruit.analytics', 'people.recruit.settings'], level: AccessLevel.READ },
      { prefixes: ['people.my-referrals'], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'hiring-manager',
    name: 'Hiring Manager',
    description: 'Reviews candidates for their roles, interviews, and approves hiring decisions and offers',
    grantPrefixes: ['people.recruit'],
    grantLevel: AccessLevel.WRITE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      {
        prefixes: [
          'people.recruit.dashboard',
          'people.recruit.pipeline',
          'people.candidates',
          'people.interviews',
          'people.offers',
          'people.recruit.requisitions',
        ],
        level: AccessLevel.WRITE,
      },
      { prefixes: ['people.jobs', 'people.recruit.analytics', 'people.recruit.assessments', 'people.recruit.referrals', 'people.recruit.talent'], level: AccessLevel.READ },
      { prefixes: ['people.my-referrals'], level: AccessLevel.WRITE },
    ],
  },
  {
    slug: 'interviewer',
    name: 'Interviewer',
    description: 'Joins assigned interviews and submits structured feedback',
    grantPrefixes: ['people.interviews'],
    grantLevel: AccessLevel.READ,
    denyPrefixes: PLATFORM_DENY,
    // `people.candidates` READ is row-scoped by RecruitAccess to applications on the user's panels.
    grantBands: [{ prefixes: ['people.interviews', 'people.candidates', 'people.recruit.dashboard'], level: AccessLevel.READ }],
  },
  {
    slug: 'technical-evaluator',
    name: 'Technical Evaluator',
    description: 'Builds coding questions, reviews assessments and grades technical submissions',
    grantPrefixes: ['people.recruit.assessments'],
    grantLevel: AccessLevel.WRITE,
    denyPrefixes: PLATFORM_DENY,
    grantBands: [
      { prefixes: ['people.recruit.assessments'], level: AccessLevel.WRITE },
      { prefixes: ['people.interviews', 'people.candidates', 'people.recruit.dashboard'], level: AccessLevel.READ },
    ],
  },
  {
    slug: 'analyst',
    name: 'Analyst',
    description: 'Dashboards, goals, and the numbers',
    grantPrefixes: ['insights'],
    grantLevel: AccessLevel.UPDATE,
    denyPrefixes: PLATFORM_DENY,
  },
  ...SUPPLY_ROLES,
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

/**
 * Highest matching band level, or null when the slug is out of scope for this role.
 * A band naming a nav group (e.g. a subsidebar) also covers the modules under it, so
 * `ancestors` (parent slugs, nearest first) count as matches; denies apply to either.
 */
export function effectiveGrantLevel(
  slug: string,
  definition: SystemRoleDefinition,
  ancestors: readonly string[] = [],
): number | null {
  const chain = [slug, ...ancestors];
  const roleDeny = definition.denyPrefixes ?? [];
  if (chain.some((s) => isDenied(s, roleDeny))) {
    return null;
  }

  let matched = false;
  let max = 0;

  for (const band of bandsFor(definition)) {
    const deny = [...roleDeny, ...(band.denyPrefixes ?? [])];
    if (chain.some((s) => isDenied(s, deny))) {
      continue;
    }
    if (!chain.some((s) => slugMatchesPrefixes(s, band.prefixes))) {
      continue;
    }
    matched = true;
    max = Math.max(max, band.level);
  }

  return matched ? max : null;
}
