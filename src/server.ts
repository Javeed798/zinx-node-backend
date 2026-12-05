import type { Server as HttpServer } from 'node:http';

export type RealtimeAttach = (server: HttpServer) => void;

import type { PlatformBootstrap } from './catalog/platform-bootstrap.js';
import type { App } from './app.js';
import type { RedisClient } from './cache/redis-client.js';
import type { Logger } from './common/logger.js';
import type { AppConfig } from './config/app-config.js';
import type { Database } from './database/database.js';
import type { Platform } from './platform/facade.js';
import { bindRealtimeBus } from './realtime/realtime-bus.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

export class Server {
  private httpServer: HttpServer | null = null;
  private shuttingDown = false;

  constructor(
    private readonly app: App,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly database: Database,
    private readonly redis: RedisClient,
    private readonly platform: Platform,
    private readonly platformBootstrap: PlatformBootstrap,
    private readonly attachRealtime: RealtimeAttach | null = null,
  ) {}

  async start(): Promise<void> {
    await this.database.assertConnected();
    await this.platformBootstrap.ensure();
    await this.redis.tryConnect();
    await this.platform.connect();

    this.httpServer = this.app.instance.listen(this.config.port, () => {
      this.logger.info(
        {
          port: this.config.port,
          env: this.config.nodeEnv,
          service: this.config.serviceName,
        },
        'server started',
      );
    });
    this.attachRealtime?.(this.httpServer);
    bindRealtimeBus(this.config.redisUrl);

    process.once('SIGTERM', () => {
      void this.shutdown('SIGTERM');
    });
    process.once('SIGINT', () => {
      void this.shutdown('SIGINT');
    });
  }

  async shutdown(signal: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    this.shuttingDown = true;
    this.logger.info({ signal }, 'shutting down');

    const force = setTimeout(() => {
      this.logger.error({ signal }, 'shutdown timed out');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    force.unref();

    const httpServer = this.httpServer;
    if (httpServer !== null) {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }).catch((error: unknown) => {
        this.logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          'error closing http server',
        );
      });
    }

    await this.platform.close();
    await this.redis.close();
    await this.database.close();
    process.exit(0);
  }
}
