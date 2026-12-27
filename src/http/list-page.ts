import { readPage, type PageQuery } from './page.js';

export type ListQuery = {
  page?: unknown;
  pageSize?: unknown;
  q?: unknown;
  type?: unknown;
  category?: unknown;
  search?: unknown;
};

/** Page only when the client sends `page`. Pickers that omit it keep the full list. */
export function requestedPage(query?: ListQuery | null): PageQuery | null {
  if (!query || query.page === undefined || query.page === '') return null;
  return readPage(query);
}

export function queryText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function pageFields(total: number, page: PageQuery | null) {
  const pageSize = page?.pageSize ?? Math.max(total, 1);
  return {
    total,
    page: page?.page ?? 1,
    pageSize,
    totalPages: total === 0 ? 1 : Math.ceil(total / pageSize),
  };
}

export function pageItems<T>(items: readonly T[], page: PageQuery | null): T[] {
  if (!page) return [...items];
  return items.slice(page.offset, page.offset + page.pageSize);
}
