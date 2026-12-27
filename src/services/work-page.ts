import { readPage } from '../http/page.js';

export type WorkPageQuery = {
  page?: number;
  pageSize?: number;
};

/** Page a visible list only when the client asks. Summary counts stay on the full filtered set. */
export function pageItems<T>(items: T[], query: WorkPageQuery) {
  if (query.page === undefined) {
    return {
      items,
      total: items.length,
      page: 1,
      pageSize: Math.max(items.length, 1),
      totalPages: 1,
    };
  }
  const page = readPage(query);
  return {
    items: items.slice(page.offset, page.offset + page.pageSize),
    total: items.length,
    page: page.page,
    pageSize: page.pageSize,
    totalPages: items.length === 0 ? 1 : Math.ceil(items.length / page.pageSize),
  };
}

export function queryPage(source: { page?: unknown; pageSize?: unknown }): WorkPageQuery {
  const page = Number(source.page);
  const pageSize = Number(source.pageSize);
  return {
    page: Number.isInteger(page) && page > 0 ? page : undefined,
    pageSize: Number.isInteger(pageSize) && pageSize > 0 ? pageSize : undefined,
  };
}

export function queryText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export type WorkListQuery = WorkPageQuery & {
  filter?: string;
  q?: string;
  health?: string;
  status?: string;
  probability?: number;
  impact?: number;
};

export function listQuery(source: object): WorkListQuery {
  const query = source as Record<string, unknown>;
  const probability = Number(query.probability);
  const impact = Number(query.impact);
  return {
    ...queryPage(query),
    filter: queryText(query.filter),
    q: queryText(query.q),
    health: queryText(query.health),
    status: queryText(query.status),
    probability: Number.isInteger(probability) && probability > 0 ? probability : undefined,
    impact: Number.isInteger(impact) && impact > 0 ? impact : undefined,
  };
}
