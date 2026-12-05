import type { EntityManager } from 'typeorm';

import type { Database } from '../database/database.js';
import type { Mapper } from '../ports/mapper.port.js';
import type { Repository } from '../ports/repository.port.js';

export abstract class BaseRepository<TEntity, TId, TRow>
  implements Repository<TEntity, TId>
{
  protected constructor(
    private readonly database: Database,
    protected readonly mapper: Mapper<TEntity, TRow>,
  ) {}

  protected manager(executor?: EntityManager): EntityManager {
    return executor ?? this.database.manager;
  }

  abstract findById(id: TId): Promise<TEntity | null>;
  abstract save(entity: TEntity): Promise<void>;
}
