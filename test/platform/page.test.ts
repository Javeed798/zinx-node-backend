import { describe, expect, it } from 'vitest';

import { DEFAULT_PAGE_SIZE, optionalPage, pageMeta, readPage } from '../../src/http/page.js';

describe('list paging', () => {
  it('defaults paged lists to 25 rows', () => {
    expect(DEFAULT_PAGE_SIZE).toBe(25);
    expect(readPage({})).toEqual({ page: 1, pageSize: 25, offset: 0 });
    expect(readPage({ page: '3', pageSize: '25' })).toEqual({ page: 3, pageSize: 25, offset: 50 });
    expect(readPage({ pageSize: '20' }).pageSize).toBe(20);
    expect(readPage({ pageSize: '7' }).pageSize).toBe(25);
  });

  it('only pages when the client asks, so pickers keep the full list', () => {
    expect(optionalPage({})).toBeNull();
    expect(optionalPage({ pageSize: 50 })).toBeNull();
    expect(optionalPage({ page: 2 })).toEqual({ page: 2, pageSize: 25, limit: 25, offset: 25 });
    expect(optionalPage({ page: 1, pageSize: 5000 })?.pageSize).toBe(200);
    expect(optionalPage({ page: 1, pageSize: 0 })?.pageSize).toBe(1);
  });

  it('reports totals and page counts', () => {
    expect(pageMeta(optionalPage({ page: 2 }), 51)).toEqual({ total: 51, page: 2, pageSize: 25, totalPages: 3 });
    expect(pageMeta(optionalPage({ page: 1 }), 0)).toEqual({ total: 0, page: 1, pageSize: 25, totalPages: 1 });
    expect(pageMeta(null, 40)).toEqual({ total: 40, page: 1, pageSize: 40, totalPages: 1 });
  });
});
