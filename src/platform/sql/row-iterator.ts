import type { UnitOfWork } from './unit-of-work.js';
import type { SqlQuery } from './query-prototype.js';

/** Iterator: walks a stable read page by page. Do not mutate the filtered set mid-scan. */
export class SqlPageIterator<T extends Record<string, unknown>>
  implements AsyncIterable<T>
{
  constructor(
    private readonly unitOfWork: UnitOfWork,
    private readonly query: SqlQuery,
    private readonly pageSize = 20,
  ) {}

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    let offset = 0;

    for (;;) {
      const limitIndex = this.query.params.length + 1;
      const offsetIndex = this.query.params.length + 2;
      const page = await this.unitOfWork.read((sql) =>
        sql.query<T>(
          `${this.query.text} LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
          [...this.query.params, this.pageSize, offset],
        ),
      );

      if (page.length === 0) {
        return;
      }

      for (const row of page) {
        yield row;
      }

      if (page.length < this.pageSize) {
        return;
      }

      offset += page.length;
    }
  }
}

/** Iterator over one already-loaded batch. */
export class RowIterator<T> implements Iterable<T> {
  constructor(private readonly rows: readonly T[]) {}

  *[Symbol.iterator](): Iterator<T> {
    for (const row of this.rows) {
      yield row;
    }
  }
}
