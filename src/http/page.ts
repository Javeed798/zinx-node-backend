export const PAGE_SIZES = [20, 50, 100] as const;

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
  const pageSize: PageSize = PAGE_SIZES.includes(rawSize as PageSize) ? (rawSize as PageSize) : 20;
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
