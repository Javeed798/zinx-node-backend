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
      forcePathStyle: true,
    };
  }
  return {
    driver: 'local',
    localRoot: config.localStorageRoot,
  };
}
