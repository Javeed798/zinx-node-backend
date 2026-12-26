/**
 * Standalone code-execution worker. Never imported by the API process.
 *
 *   npm run code-runner
 *
 * Env:
 *   REDIS_URL                       queue transport (required)
 *   CODE_RUNNER_DRIVER              docker | process   (default: docker, falls back to process outside production)
 *   CODE_RUNNER_CONCURRENCY         parallel jobs (default 2)
 *   CODE_RUNNER_ALLOW_PROCESS       set to "true" to permit the unsandboxed process driver in production
 */
import { hostname } from 'node:os';
import { config as loadEnv } from 'dotenv';
import { Redis } from 'ioredis';

import { DockerDriver, ProcessDriver, type RunnerDriver } from './drivers.js';
import { CodeExecutor } from './executor.js';
import { RUNNER_HEARTBEAT, RUNNER_QUEUE, runnerResultKey, type RunJob, type RunResult } from './protocol.js';

loadEnv();

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), svc: 'code-runner', msg, ...extra })}\n`);

async function pickDriver(): Promise<RunnerDriver> {
  const wanted = (process.env.CODE_RUNNER_DRIVER ?? 'docker').toLowerCase();
  const production = process.env.NODE_ENV === 'production';
  if (wanted === 'docker') {
    const docker = new DockerDriver();
    await docker.init();
    if (docker.languages().length) return docker;
    log('docker unavailable');
    if (production && process.env.CODE_RUNNER_ALLOW_PROCESS !== 'true') {
      throw new Error('Docker is required in production (set CODE_RUNNER_ALLOW_PROCESS=true to override)');
    }
  } else if (production && process.env.CODE_RUNNER_ALLOW_PROCESS !== 'true') {
    throw new Error('The process driver is not sandboxed; set CODE_RUNNER_ALLOW_PROCESS=true to use it in production');
  }
  log('using process driver — development only, code is not network/filesystem isolated');
  return new ProcessDriver();
}

async function main() {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error('REDIS_URL is required');
  const driver = await pickDriver();
  await driver.init();
  const executor = new CodeExecutor(driver);
  const concurrency = Math.max(1, Math.min(16, Number(process.env.CODE_RUNNER_CONCURRENCY ?? 2) || 2));
  const languages = [...driver.languages(), 'sql'];
  const publisher = new Redis(redisUrl, { maxRetriesPerRequest: null });
  let busy = 0;
  let stopping = false;

  const beat = async () => {
    const payload = { driver: driver.name, languages, concurrency, busy, at: Date.now(), host: hostname() };
    await publisher.set(RUNNER_HEARTBEAT, JSON.stringify(payload), 'EX', 15).catch(() => undefined);
  };
  await beat();
  const heartbeat = setInterval(() => void beat(), 5000);
  log('ready', { driver: driver.name, languages, concurrency });

  const loop = async (slot: number) => {
    const conn = new Redis(redisUrl, { maxRetriesPerRequest: null });
    while (!stopping) {
      let raw: [string, string] | null = null;
      try {
        raw = await conn.brpop(RUNNER_QUEUE, 5);
      } catch (err) {
        log('queue error', { slot, err: err instanceof Error ? err.message : String(err) });
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (!raw) continue;
      let job: RunJob;
      try {
        job = JSON.parse(raw[1]) as RunJob;
      } catch {
        continue;
      }
      if (Date.now() - job.enqueuedAt > 60_000) {
        log('dropping stale job', { id: job.id });
        continue;
      }
      busy++;
      let result: RunResult;
      try {
        result = await executor.execute(job);
      } catch (err) {
        result = { id: job.id, status: 'error', driver: driver.name, compile: null, tests: [], timeMs: 0, memoryKb: null, message: err instanceof Error ? err.message : String(err) };
      } finally {
        busy--;
      }
      log('executed', { id: job.id, language: job.language, status: result.status, tests: result.tests.length, ms: result.timeMs });
      const key = runnerResultKey(job.id);
      await publisher.multi().lpush(key, JSON.stringify(result)).expire(key, 120).exec().catch(() => undefined);
    }
    conn.disconnect();
  };

  const workers = Array.from({ length: concurrency }, (_, i) => loop(i));
  const shutdown = () => {
    stopping = true;
    clearInterval(heartbeat);
    void publisher.del(RUNNER_HEARTBEAT).finally(() => {
      publisher.disconnect();
      setTimeout(() => process.exit(0), 6000).unref();
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await Promise.all(workers);
  process.exit(0);
}

main().catch((err) => {
  log('fatal', { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
