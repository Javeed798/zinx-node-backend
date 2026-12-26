import type { Request, RequestHandler } from 'express';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_HEX = /\b[0-9a-f]{24,}\b/gi;
const NUMBER = /\/\d+(?=\/|$)/g;

/**
 * Route label for a request. Uses the matched Express template when there is one, and collapses
 * ids and tokens in mount paths (e.g. `/workspaces/:workspaceId` arrives resolved in `baseUrl`).
 * Unmatched requests share one label, so scanners cannot create unbounded series.
 */
export function routeLabel(req: Request): string {
  const template = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof template !== 'string') return 'unmatched';
  return `${req.baseUrl}${template === '/' ? '' : template}`.replace(UUID, ':id').replace(LONG_HEX, ':token').replace(NUMBER, '/:n') || '/';
}

export type GaugeSample = number | { labels: Record<string, string>; value: number }[];

/**
 * Process-wide metrics on a private registry (not the client library's global one), so tests and
 * multiple app instances do not collide. RED metrics for HTTP, plus hooks other modules use.
 */
export class Metrics {
  readonly registry = new Registry();
  private readonly httpDuration: Histogram<'method' | 'route' | 'status'>;
  private readonly inFlight: Gauge;
  private readonly rateLimited: Counter<'policy'>;
  private readonly idempotency: Counter<'outcome'>;

  constructor(labels: Record<string, string> = {}, defaults = true) {
    this.registry.setDefaultLabels(labels);
    if (defaults) collectDefaultMetrics({ register: this.registry, eventLoopMonitoringPrecision: 20 });
    this.httpDuration = new Histogram({
      name: 'http_server_request_duration_seconds',
      help: 'HTTP request latency by route template and status class',
      labelNames: ['method', 'route', 'status'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });
    this.inFlight = new Gauge({ name: 'http_server_requests_in_flight', help: 'Requests currently being served', registers: [this.registry] });
    this.rateLimited = new Counter({ name: 'rate_limit_refusals_total', help: 'Requests refused by a rate policy', labelNames: ['policy'], registers: [this.registry] });
    this.idempotency = new Counter({
      name: 'idempotency_requests_total',
      help: 'Idempotency-Key outcomes (acquired, replayed, in_progress, mismatch, store_error)',
      labelNames: ['outcome'],
      registers: [this.registry],
    });
  }

  /** Express middleware recording latency per route. Mount before the routers. */
  http(): RequestHandler {
    return (req, res, next) => {
      const end = this.httpDuration.startTimer();
      this.inFlight.inc();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.inFlight.dec();
        end({ method: req.method, route: routeLabel(req), status: res.writableFinished ? `${Math.floor(res.statusCode / 100)}xx` : 'aborted' });
      };
      res.once('finish', finish);
      res.once('close', finish);
      next();
    };
  }

  onRateLimited(policy: string): void {
    this.rateLimited.inc({ policy });
  }

  onIdempotency(outcome: string): void {
    this.idempotency.inc({ outcome });
  }

  /**
   * A gauge read at scrape time (pull model): the source of truth stays in the owning module,
   * and nothing is computed between scrapes. Failing collectors report no sample.
   */
  gauge(name: string, help: string, collect: () => GaugeSample | Promise<GaugeSample>, labelNames: string[] = []): void {
    new Gauge({
      name,
      help,
      labelNames,
      registers: [this.registry],
      async collect() {
        this.reset();
        try {
          const sample = await collect();
          if (typeof sample === 'number') this.set(sample);
          else for (const s of sample) this.set(s.labels, s.value);
        } catch {
          // Unlabelled gauges always emit a sample; NaN (shown as a gap) is honest where 0 would lie.
          if (!labelNames.length) this.set(Number.NaN);
        }
      },
    });
  }

  async render(): Promise<{ contentType: string; body: string }> {
    return { contentType: this.registry.contentType, body: await this.registry.metrics() };
  }
}
