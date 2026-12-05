import { config as loadEnv } from 'dotenv';

import { AppConfig } from '../config/app-config.js';
import { createMigrateDataSource } from './data-source.js';

loadEnv();

const direction = process.argv[2] === 'down' ? 'down' : 'up';
const config = AppConfig.load();
const dataSource = createMigrateDataSource(config);

await dataSource.initialize();

try {
  if (direction === 'down') {
    await dataSource.undoLastMigration();
    console.log('Reverted last migration');
  } else {
    const ran = await dataSource.runMigrations();
    console.log(
      ran.length === 0
        ? 'No pending migrations'
        : `Ran ${ran.length} migration(s): ${ran.map((item) => item.name).join(', ')}`,
    );
  }
} finally {
  await dataSource.destroy();
}
