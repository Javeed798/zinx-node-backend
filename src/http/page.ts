import { z } from 'zod';

export const PAGE_SIZES = [20, 25, 50, 100] as const;

export const DEFAULT_PAGE_SIZE = 25;

export type PageSize = (typeof PAGE_SIZES)[number];

export type PageQuery = {
  page: number;
  pageSize: PageSize;
  offset: number;
};

export type Page<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};

export function readPage(source: { page?: unknown; pageSize?: unknown }): PageQuery {
  const rawSize = Number(source.pageSize);
  const pageSize: PageSize = PAGE_SIZES.includes(rawSize as PageSize) ? (rawSize as PageSize) : DEFAULT_PAGE_SIZE;
  const rawPage = Number(source.page);
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function pageOf<T>(items: T[], total: number, query: PageQuery): Page<T> {
  const totalPages = total === 0 ? 1 : Math.ceil(total / query.pageSize);
  return {
    items,
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages,
  };
}

/** Zod fields for lists that page only when the client asks (`page` present); older callers keep the full list. */
export const optionalPageFields = {
  page: z.coerce.number().int().min(1).max(100_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
};

export type OptionalPage = { page: number; pageSize: number; limit: number; offset: number };

export function optionalPage(query: { page?: number; pageSize?: number }): OptionalPage | null {
  if (query.page === undefined) return null;
  const page = Math.max(1, Math.floor(query.page));
  const pageSize = Math.min(Math.max(Math.floor(query.pageSize ?? DEFAULT_PAGE_SIZE), 1), 200);
  return { page, pageSize, limit: pageSize, offset: (page - 1) * pageSize };
}

/** Page metadata for a response; a null page means the whole (capped) list was returned. */
export function pageMeta(page: OptionalPage | null, total: number) {
  const pageSize = page?.pageSize ?? Math.max(total, 1);
  return { total, page: page?.page ?? 1, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}
