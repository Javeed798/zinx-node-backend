import type { AppConfig } from '../config/app-config.js';
import type { ObjectStoreConfig } from './object-store.js';

export function objectStoreConfigFromApp(config: AppConfig): ObjectStoreConfig {
  if (config.storageDriver === 'minio') {
    return {
      driver: 'minio',
      endpoint: config.minioEndpoint,
      region: config.minioRegion,
      bucket: config.minioBucket,
      accessKey: config.minioAccessKey,
      secretKey: config.minioSecretKey,
      forcePathStyle: pathStyleFor(config.minioEndpoint),
    };
  }
  return {
    driver: 'local',
    localRoot: config.localStorageRoot,
  };
}

function pathStyleFor(endpoint: string): boolean {
  const override = process.env.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  if (override === 'true' || override === '1') return true;
  if (override === 'false' || override === '0') return false;
  try {
    const host = new URL(endpoint).hostname;
    return !(host === 'amazonaws.com' || host.endsWith('.amazonaws.com'));
  } catch {
    return true;
  }
}
