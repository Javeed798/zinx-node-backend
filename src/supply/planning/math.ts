/**
 * Demand planning maths: forecasting models, model selection by backtest,
 * ABC/XYZ classification and stock policy (safety stock, reorder point, EOQ).
 * Everything here is pure and deterministic so it can be unit tested without a database.
 */

export type ForecastMethod = 'sma' | 'ses' | 'holt' | 'croston';
export type PlanningPolicy = 'rop' | 'min_max' | 'periodic' | 'lot_for_lot';

export type ForecastResult = {
  method: ForecastMethod;
  /** One value per future period, never negative. */
  forecast: number[];
  /** Weighted absolute percentage error of the holdout backtest (null when it could not be measured). */
  errorPct: number | null;
  /** Signed forecast bias over the holdout, as a percentage of actual demand. */
  biasPct: number | null;
};

const round = (value: number, places = 4) => {
  const f = 10 ** places;
  return Math.round((value + Number.EPSILON) * f) / f;
};

export function mean(values: readonly number[]): number {
  return values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0;
}

/** Sample standard deviation (n − 1); zero for fewer than two points. */
export function stdev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / (values.length - 1));
}

/**
 * Inverse of the standard normal CDF (Acklam's rational approximation, |error| < 1.2e-9).
 * Turns a cycle service level (e.g. 0.95) into the safety factor z (≈ 1.645).
 */
export function inverseNormal(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError('probability must be in (0, 1)');
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - low) return -inverseNormal(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

// ---- models: each returns `horizon` forecasts fitted on `history` (oldest first)

function smaForecast(history: readonly number[], horizon: number, window = 4): number[] {
  const tail = history.slice(-Math.max(1, Math.min(window, history.length)));
  return Array(horizon).fill(Math.max(0, mean(tail)));
}

/** One-step-ahead squared error of simple exponential smoothing for a given alpha. */
function sesFit(history: readonly number[], alpha: number): { level: number; sse: number } {
  let level = history[0] ?? 0;
  let sse = 0;
  for (let t = 1; t < history.length; t++) {
    const e = history[t]! - level;
    sse += e * e;
    level += alpha * e;
  }
  return { level, sse };
}

const ALPHAS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
const BETAS = [0.05, 0.1, 0.2, 0.3];
const DAMPING = 0.9;

function sesForecast(history: readonly number[], horizon: number): number[] {
  if (history.length === 0) return Array(horizon).fill(0);
  let best = sesFit(history, ALPHAS[0]!);
  for (const alpha of ALPHAS.slice(1)) {
    const fit = sesFit(history, alpha);
    if (fit.sse < best.sse) best = fit;
  }
  return Array(horizon).fill(Math.max(0, best.level));
}

/** Holt's linear trend with damping, so a recent rise or fall flattens out instead of compounding. */
function holtForecast(history: readonly number[], horizon: number): number[] {
  if (history.length < 3) return sesForecast(history, horizon);
  let best: { level: number; trend: number; sse: number } | null = null;
  for (const alpha of ALPHAS) {
    for (const beta of BETAS) {
      let level = history[0]!;
      let trend = history[1]! - history[0]!;
      let sse = 0;
      for (let t = 1; t < history.length; t++) {
        const predicted = level + DAMPING * trend;
        const e = history[t]! - predicted;
        sse += e * e;
        const prev = level;
        level = predicted + alpha * e;
        trend = DAMPING * trend + beta * (level - prev - DAMPING * trend);
      }
      if (!best || sse < best.sse) best = { level, trend, sse };
    }
  }
  const out: number[] = [];
  let damp = 0;
  for (let k = 1; k <= horizon; k++) {
    damp += DAMPING ** k;
    out.push(Math.max(0, best!.level + damp * best!.trend));
  }
  return out;
}

/**
 * Croston's method with the Syntetos–Boylan bias correction, for intermittent demand
 * (many periods with no demand): smooths demand size and the interval between demands separately.
 */
function crostonForecast(history: readonly number[], horizon: number, alpha = 0.1): number[] {
  let size = 0;
  let interval = 0;
  let gap = 1;
  let started = false;
  for (const value of history) {
    if (value > 0) {
      if (!started) {
        size = value;
        interval = gap;
        started = true;
      } else {
        size += alpha * (value - size);
        interval += alpha * (gap - interval);
      }
      gap = 1;
    } else {
      gap++;
    }
  }
  const rate = started && interval > 0 ? (1 - alpha / 2) * (size / interval) : 0;
  return Array(horizon).fill(Math.max(0, rate));
}

const MODELS: Record<ForecastMethod, (history: readonly number[], horizon: number) => number[]> = {
  sma: smaForecast,
  ses: sesForecast,
  holt: holtForecast,
  croston: crostonForecast,
};

export function zeroShare(history: readonly number[]): number {
  return history.length ? history.filter((v) => v <= 0).length / history.length : 1;
}

/** Holdout errors for a method: fit on the head, compare forecasts with the tail. */
function backtest(method: ForecastMethod, history: readonly number[], holdout: number): { wape: number; bias: number; mae: number } {
  const train = history.slice(0, history.length - holdout);
  const actual = history.slice(history.length - holdout);
  const predicted = MODELS[method](train, holdout);
  let abs = 0;
  let signed = 0;
  const total = actual.reduce((s, v) => s + v, 0);
  actual.forEach((a, i) => {
    abs += Math.abs(predicted[i]! - a);
    signed += predicted[i]! - a;
  });
  return { wape: total > 0 ? abs / total : Number.POSITIVE_INFINITY, bias: total > 0 ? signed / total : 0, mae: abs / holdout };
}

/**
 * Forecasts `horizon` periods. `auto` backtests every candidate on the most recent
 * quarter of history (at least 2, at most 8 periods) and keeps the one with the lowest
 * absolute error; simpler models win ties. Intermittent series also try Croston.
 */
export function forecastDemand(history: readonly number[], horizon: number, method: ForecastMethod | 'auto' = 'auto'): ForecastResult {
  const total = history.reduce((s, v) => s + v, 0);
  if (history.length === 0 || total <= 0) return { method: method === 'auto' ? 'sma' : method, forecast: Array(horizon).fill(0), errorPct: null, biasPct: null };
  const holdout = Math.min(8, Math.max(2, Math.floor(history.length / 4)));
  const canTest = history.length - holdout >= 4;
  const intermittent = zeroShare(history) >= 0.4;

  let chosen: ForecastMethod;
  let errors: { wape: number; bias: number; mae: number } | null = null;
  if (method !== 'auto') {
    chosen = method;
    if (canTest) errors = backtest(method, history, holdout);
  } else if (!canTest) {
    chosen = intermittent ? 'croston' : 'sma';
  } else {
    const candidates: ForecastMethod[] = intermittent ? ['sma', 'ses', 'croston'] : ['sma', 'ses', 'holt'];
    chosen = candidates[0]!;
    for (const candidate of candidates) {
      const result = backtest(candidate, history, holdout);
      if (!errors || result.mae < errors.mae - 1e-9) {
        errors = result;
        chosen = candidate;
      }
    }
  }
  const forecast = MODELS[chosen](history, horizon).map((v) => round(v));
  const finite = errors && Number.isFinite(errors.wape);
  return {
    method: chosen,
    forecast,
    errorPct: finite ? round(errors!.wape * 100, 2) : null,
    biasPct: finite ? round(errors!.bias * 100, 2) : null,
  };
}

// ---- classification

export type AbcThresholds = { a: number; b: number };

/**
 * Pareto (ABC) classes by annual consumption value: an item is A while the value ranked
 * above it is still under `a` of the total, B under `b`, otherwise C. Zero-value items are C.
 * O(n log n) for the sort; ties are broken by id so runs are reproducible.
 */
export function classifyAbc(rows: readonly { id: string; value: number }[], thresholds: AbcThresholds = { a: 0.8, b: 0.95 }): Map<string, 'A' | 'B' | 'C'> {
  const out = new Map<string, 'A' | 'B' | 'C'>();
  const total = rows.reduce((s, r) => s + Math.max(r.value, 0), 0);
  const sorted = [...rows].sort((x, y) => y.value - x.value || (x.id < y.id ? -1 : 1));
  let before = 0;
  for (const row of sorted) {
    if (total <= 0 || row.value <= 0) out.set(row.id, 'C');
    else {
      const share = before / total;
      out.set(row.id, share < thresholds.a ? 'A' : share < thresholds.b ? 'B' : 'C');
    }
    before += Math.max(row.value, 0);
  }
  return out;
}

/** Demand variability class from the coefficient of variation of period demand. */
export function classifyXyz(cv: number | null): 'X' | 'Y' | 'Z' {
  if (cv === null || !Number.isFinite(cv)) return 'Z';
  return cv <= 0.5 ? 'X' : cv <= 1 ? 'Y' : 'Z';
}

// ---- stock policy

export type PolicyInput = {
  dailyDemand: number;
  dailyStd: number;
  leadTimeDays: number;
  reviewDays: number;
  serviceLevel: number;
  unitCost: number;
  orderCost: number;
  holdingPct: number;
  minOrderQty: number;
  orderMultiple: number;
  decimals: number;
  policy: PlanningPolicy;
};

export type Policy = { safetyStock: number; reorderPoint: number; eoq: number; min: number; max: number };

/** Rounds an order up to the minimum order quantity, the pack multiple and the unit's precision. */
export function roundOrder(quantity: number, minOrderQty: number, multiple: number, decimals = 4): number {
  if (quantity <= 0) return 0;
  let q = Math.max(quantity, minOrderQty);
  if (multiple > 0) q = Math.ceil(q / multiple - 1e-9) * multiple;
  const f = 10 ** Math.max(0, Math.min(decimals, 4));
  return Math.ceil(q * f - 1e-9) / f;
}

/**
 * Continuous review (`rop`) protects the lead time; periodic, min/max and lot-for-lot
 * protect lead time plus review period. Safety stock = z·σ·√protection, reorder point =
 * expected demand over the protection interval + safety stock, EOQ = √(2DS/H) when order
 * and holding costs are known, otherwise one review period of demand.
 */
export function stockPolicy(input: PolicyInput): Policy {
  const d = Math.max(input.dailyDemand, 0);
  if (d === 0) return { safetyStock: 0, reorderPoint: 0, eoq: 0, min: 0, max: 0 };
  const protection = Math.max(input.leadTimeDays + (input.policy === 'rop' ? 0 : input.reviewDays), 1);
  const z = inverseNormal(Math.min(Math.max(input.serviceLevel, 0.5), 0.9999));
  const safetyStock = Math.max(0, z * input.dailyStd * Math.sqrt(protection));
  const reorderPoint = d * protection + safetyStock;
  const annual = d * 365;
  const holding = input.unitCost * (input.holdingPct / 100);
  const cycle = d * Math.max(input.reviewDays, 1);
  const raw = input.policy !== 'lot_for_lot' && input.orderCost > 0 && holding > 0 ? Math.sqrt((2 * annual * input.orderCost) / holding) : cycle;
  const eoq = roundOrder(raw, input.minOrderQty, input.orderMultiple, input.decimals);
  const up = (v: number) => roundOrder(v, 0, 0, input.decimals);
  return {
    safetyStock: up(safetyStock),
    reorderPoint: up(reorderPoint),
    eoq,
    min: up(reorderPoint),
    max: up(reorderPoint + eoq),
  };
}

export type PlanAction = 'order' | 'expedite' | 'ok' | 'excess' | 'no_demand';

export type PlanInput = {
  policy: Policy;
  dailyDemand: number;
  leadTimeDays: number;
  available: number;
  onOrder: number;
  requested: number;
  minOrderQty: number;
  orderMultiple: number;
  decimals: number;
};

export type PlanOutcome = { action: PlanAction; plannedQty: number; coverageDays: number | null; stockoutInDays: number | null; orderInDays: number | null };

/**
 * Net requirements for one item. The inventory position (available + on order + already
 * requested) is compared with the reorder point; at or below it, order up to the max.
 * Existing orders that cannot arrive before available stock runs out are flagged to expedite,
 * and stock above max plus 90 days of demand is flagged as excess.
 */
export function planItem(input: PlanInput): PlanOutcome {
  const d = Math.max(input.dailyDemand, 0);
  const position = input.available + input.onOrder + input.requested;
  if (d === 0) return { action: 'no_demand', plannedQty: 0, coverageDays: null, stockoutInDays: null, orderInDays: null };
  const coverageDays = round(Math.max(input.available, 0) / d, 2);
  const stockoutInDays = Math.floor(Math.max(input.available, 0) / d);
  if (position <= input.policy.reorderPoint) {
    const need = Math.max(input.policy.max - position, input.policy.eoq);
    return { action: 'order', plannedQty: roundOrder(need, input.minOrderQty, input.orderMultiple, input.decimals), coverageDays, stockoutInDays, orderInDays: 0 };
  }
  const orderInDays = Math.floor((position - input.policy.reorderPoint) / d);
  if (input.onOrder + input.requested > 0 && input.available < d * input.leadTimeDays) {
    return { action: 'expedite', plannedQty: 0, coverageDays, stockoutInDays, orderInDays };
  }
  if (input.available > input.policy.max + d * 90) return { action: 'excess', plannedQty: 0, coverageDays, stockoutInDays, orderInDays };
  return { action: 'ok', plannedQty: 0, coverageDays, stockoutInDays, orderInDays };
}
