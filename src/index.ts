import 'reflect-metadata';
import { config as loadEnv } from 'dotenv';

import { CompositionRoot } from './composition/root.js';

loadEnv();

const root = CompositionRoot.bootstrap();

try {
  await root.start();
} catch (error) {
  console.error(
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
}
