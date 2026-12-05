import { randomUUID } from 'node:crypto';

import type { Database } from '../database/database.js';
import { OPTION_DEFAULTS } from './option-catalog.js';

export class OptionSeeder {
  constructor(private readonly database: Database) {}

  async ensure(): Promise<void> {
    for (const item of OPTION_DEFAULTS) {
      await this.database.manager.query(
        `INSERT INTO cfg_options (id, kind, name, code, symbol, color, position, is_locked)
         SELECT $1, $2, $3, $4, $5, $6, $7, true
          WHERE NOT EXISTS (
            SELECT 1 FROM cfg_options
             WHERE organization_id IS NULL
               AND kind = $2
               AND code = $4
               AND deleted_at IS NULL
          )`,
        [randomUUID(), item.kind, item.name, item.code, item.symbol ?? null, item.color ?? null, item.position],
      );
      if (item.color) {
        await this.database.manager.query(
          `UPDATE cfg_options
              SET color = $3
            WHERE organization_id IS NULL
              AND kind = $1
              AND code = $2
              AND deleted_at IS NULL
              AND color IS NULL`,
          [item.kind, item.code, item.color],
        );
      }
    }
  }
}
