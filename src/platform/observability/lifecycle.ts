import { Router } from 'express';

import type { HealthProbe } from '../../ports/health-probe.port.js';

export type LifecycleState = 'starting' | 'ready' | 'draining';

/**
 * Process lifecycle for load balancers and orchestrators.
 * - Liveness: the process can serve at all (restart it if not).
 * - Readiness: send it traffic. False while starting, when a required dependency is down, and
 *   from the moment shutdown begins, so the balancer stops routing before connections close.
 */
export class Lifecycle {
  private current: LifecycleState = 'starting';
  private readonly since = Date.now();

  get state(): LifecycleState {
    return this.current;
  }

  markReady(): void {
    if (this.current === 'starting') this.current = 'ready';
  }

  beginDrain(): void {
    this.current = 'draining';
  }

  get uptimeSeconds(): number {
    return Math.round((Date.now() - this.since) / 1000);
  }
}

/**
 * `GET /live` and `GET /ready`. Readiness checks only dependencies the process cannot serve
 * without (`required`); optional ones are reported but do not fail the probe, because taking
 * every instance out when a shared cache blips turns a degradation into an outage.
 */
export function createProbeRouter(lifecycle: Lifecycle, probes: { required: readonly HealthProbe[]; optional?: readonly HealthProbe[] }, timeoutMs = 1_500): Router {
  const r = Router();
  const check = async (probe: HealthProbe) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([probe.ping().catch(() => false), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  r.get('/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'alive', state: lifecycle.state, uptimeSeconds: lifecycle.uptimeSeconds });
  });
  r.get('/ready', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const [required, optional] = await Promise.all([
      Promise.all(probes.required.map(async (p) => [p.name, await check(p)] as const)),
      Promise.all((probes.optional ?? []).map(async (p) => [p.name, await check(p)] as const)),
    ]);
    const ready = lifecycle.state === 'ready' && required.every(([, up]) => up);
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      state: lifecycle.state,
      checks: Object.fromEntries([...required, ...optional].map(([name, up]) => [name, up ? 'up' : 'down'])),
    });
  });
  return r;
}
