import type { ProductKey } from '../catalog/product-modules.js';

const WORKSPACE = /^\/api\/v1\/workspaces\/([0-9a-f-]{36})(?:\/(.*))?$/i;
const PUBLIC_WORKSPACE = /^\/api\/v1\/public\/(?:shop|partner|help|growth\/(?:book|pages)|suite\/(?:events|pages|sites|listings|bio|checkout|wiki|cards|office|write|deck|pdf|webinar|academy|status|apps))\/([0-9a-f-]{36})/i;

const PREFIX_PRODUCT: Record<string, ProductKey> = {
  crm: 'crm',
  people: 'peo',
  automations: 'aut',
  sales: 'sls',
  finance: 'fin',
  insights: 'ins',
  supply: 'scm',
  manufacturing: 'mfg',
  service: 'svc',
  pos: 'pos',
  store: 'shp',
  partners: 'crm',
  'deal-desk': 'sls',
  'project-accounting': 'fin',
  approvals: 'wrk',
};

const WORK_PREFIXES = new Set([
  'projects',
  'docs',
  'doc-assets',
  'doc-folders',
  'chat',
  'files',
  'whiteboards',
  'whiteboard-templates',
  'board-integrations',
  'sprints',
  'backlog',
  'calendar',
  'teams',
  'overview',
  'search',
  'board',
  'pins',
  'invitations',
  'work',
]);

const WORK_ROOTS = [/^\/api\/v1\/notifications(?:\/|$)/, /^\/api\/v1\/projects(?:\/|$)/, /^\/api\/v1\/docs(?:\/|$)/, /^\/api\/v1\/teams(?:\/|$)/];

export type EntitlementTarget = {
  workspaceId: string | null;
  productKey: ProductKey | null;
  subscriptionOnly: boolean;
};

export function entitlementTarget(path: string, fallbackWorkspaceId: string | null): EntitlementTarget | null {
  const clean = path.split('?')[0] ?? path;
  if (
    clean.startsWith('/api/v1/auth') ||
    clean.startsWith('/api/v1/billing') ||
    clean.startsWith('/api/v1/public/billing') ||
    clean.startsWith('/api/v1/public/work') ||
    clean.startsWith('/api/v1/public/work-intake') ||
    clean.startsWith('/api/v1/me') ||
    clean.startsWith('/api/v1/organizations') ||
    clean.startsWith('/health') ||
    clean.startsWith('/metrics')
  ) {
    return null;
  }
  if (clean.startsWith('/api/v1/invitations')) {
    return { workspaceId: fallbackWorkspaceId, productKey: null, subscriptionOnly: true };
  }
  if (clean.startsWith('/api/v1/rbac') || clean.startsWith('/api/v1/options') || clean.startsWith('/api/v1/supply-scan')) {
    return { workspaceId: fallbackWorkspaceId, productKey: clean.startsWith('/api/v1/supply-scan') ? 'scm' : null, subscriptionOnly: true };
  }
  if (clean.startsWith('/api/v1/vendor-portal')) {
    return { workspaceId: fallbackWorkspaceId, productKey: 'scm', subscriptionOnly: false };
  }
  if (clean.startsWith('/api/v1/careers')) {
    return { workspaceId: fallbackWorkspaceId, productKey: 'peo', subscriptionOnly: false };
  }

  const publicWs = PUBLIC_WORKSPACE.exec(clean);
  if (publicWs) {
    const product = publicProduct(clean);
    return { workspaceId: publicWs[1] ?? null, productKey: product, subscriptionOnly: product === null };
  }

  const match = WORKSPACE.exec(clean);
  if (match) {
    const workspaceId = match[1] ?? null;
    const rest = match[2] ?? '';
    const head = rest.split('/')[0] ?? '';
    if (!head || head === 'products' || head === 'members' || head === 'settings' || head === 'actions') {
      return { workspaceId, productKey: null, subscriptionOnly: head !== 'settings' && head !== 'products' };
    }
    if (head === 'settings' || head === 'vault') return { workspaceId, productKey: null, subscriptionOnly: false };
    const product = PREFIX_PRODUCT[head] ?? (WORK_PREFIXES.has(head) ? 'wrk' : null);
    return { workspaceId, productKey: product, subscriptionOnly: product === null };
  }

  if (WORK_ROOTS.some((re) => re.test(clean))) {
    return { workspaceId: fallbackWorkspaceId, productKey: 'wrk', subscriptionOnly: false };
  }

  if (clean.startsWith('/api/v1/')) {
    return { workspaceId: fallbackWorkspaceId, productKey: null, subscriptionOnly: true };
  }
  return null;
}

function publicProduct(path: string): ProductKey | null {
  if (path.includes('/public/shop')) return 'shp';
  if (path.includes('/public/partner')) return 'crm';
  if (path.includes('/public/growth')) return 'crm';
  if (path.includes('/public/suite/events') || path.includes('/public/suite/pages') || path.includes('/public/suite/sites') || path.includes('/public/suite/links') || path.includes('/public/suite/listings') || path.includes('/public/suite/bio') || path.includes('/public/suite/cards') || path.includes('/public/suite/webinar') || path.includes('/public/suite/academy')) return 'crm';
  if (path.includes('/public/suite/wiki') || path.includes('/public/suite/office') || path.includes('/public/suite/write') || path.includes('/public/suite/deck') || path.includes('/public/suite/pdf') || path.includes('/public/suite/apps')) return 'wrk';
  if (path.includes('/public/suite/status')) return 'svc';
  if (path.includes('/public/suite/checkout')) return 'fin';
  if (path.includes('/public/suite/rooms')) return 'wrk';
  if (path.includes('/public/suite/assist')) return 'svc';
  if (path.includes('/public/suite/certificates')) return 'peo';
  if (path.includes('/public/help')) return 'svc';
  if (path.includes('/public/work')) return 'wrk';
  return null;
}

export function billingEscape(path: string, method: string): boolean {
  const clean = path.split('?')[0] ?? path;
  if (
    clean.startsWith('/api/v1/auth') ||
    clean.startsWith('/api/v1/billing') ||
    clean.startsWith('/api/v1/public/billing') ||
    clean.startsWith('/api/v1/public/work') ||
    clean.startsWith('/api/v1/public/work-intake') ||
    clean.startsWith('/api/v1/me') ||
    clean.startsWith('/api/v1/organizations') ||
    clean.startsWith('/api/v1/invitations/preview') ||
    /\/api\/v1\/invitations\/[^/]+\/accept$/.test(clean)
  ) {
    return true;
  }
  if (clean === '/api/v1/workspaces' && method === 'GET') return true;
  if (/^\/api\/v1\/workspaces\/[0-9a-f-]{36}$/i.test(clean) && method === 'GET') return true;
  if (/^\/api\/v1\/workspaces\/[0-9a-f-]{36}\/products$/i.test(clean) && method === 'GET') return true;
  if (/^\/api\/v1\/workspaces\/[0-9a-f-]{36}\/settings(?:\/|$)/i.test(clean)) return true;
  return false;
}
