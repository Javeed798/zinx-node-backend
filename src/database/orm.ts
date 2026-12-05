import type { DataSource, EntityManager } from 'typeorm';

let bound: DataSource | null = null;

export function bindOrm(dataSource: DataSource): void {
  bound = dataSource;
}

export function orm(): EntityManager {
  if (bound === null || !bound.isInitialized) {
    throw new Error('TypeORM is not initialized');
  }
  return bound.manager;
}
