/**
 * Wire format between the API (producer) and the isolated code-runner process
 * (consumer). Jobs travel over a Redis list; results come back on a per-job key.
 */

export const RUNNER_QUEUE = 'zinx:code-runner:jobs';
export const RUNNER_HEARTBEAT = 'zinx:code-runner:heartbeat';
export const runnerResultKey = (id: string) => `zinx:code-runner:result:${id}`;

export type CompareMode = 'exact' | 'trim' | 'tokens';

export type RunFile = { path: string; content: string };

export type RunTest = {
  id: string;
  input: string;
  expected?: string | null;
  hidden?: boolean;
};

export type RunLimits = {
  timeMs: number;
  memoryMb: number;
  outputKb: number;
};

export type SqlJob = {
  schema: string;
  seed: string;
  expectedQuery?: string | null;
  orderMatters?: boolean;
};

export type RunJob = {
  id: string;
  language: string;
  files: RunFile[];
  entry?: string | null;
  tests: RunTest[];
  compareMode: CompareMode;
  limits: RunLimits;
  sql?: SqlJob | null;
  enqueuedAt: number;
};

export type TestStatus = 'passed' | 'failed' | 'error' | 'timeout' | 'memory' | 'ran';

export type TestOutcome = {
  id: string;
  status: TestStatus;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timeMs: number;
  memoryKb: number | null;
  expected?: string | null;
  hidden?: boolean;
  /** SQL questions return a table instead of plain stdout. */
  table?: { columns: string[]; rows: unknown[][] } | null;
};

export type RunStatus = 'ok' | 'compile_error' | 'runtime_error' | 'timeout' | 'error' | 'unsupported';

export type RunResult = {
  id: string;
  status: RunStatus;
  driver: string;
  compile: { stdout: string; stderr: string; exitCode: number | null } | null;
  tests: TestOutcome[];
  timeMs: number;
  memoryKb: number | null;
  message?: string;
};

export type RunnerHeartbeat = {
  driver: string;
  languages: string[];
  concurrency: number;
  busy: number;
  at: number;
  host: string;
};

/** Normalises program output before comparing against the expected answer. */
export function outputsMatch(actual: string, expected: string, mode: CompareMode): boolean {
  if (mode === 'exact') return actual === expected;
  if (mode === 'tokens') {
    const a = actual.trim().split(/\s+/).filter(Boolean);
    const b = expected.trim().split(/\s+/).filter(Boolean);
    return a.length === b.length && a.every((token, i) => token === b[i]);
  }
  const norm = (s: string) =>
    s
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.replace(/\s+$/, ''))
      .join('\n')
      .trim();
  return norm(actual) === norm(expected);
}
