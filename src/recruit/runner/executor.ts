import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';

import type { RunnerDriver, StepResult } from './drivers.js';
import { languageById } from './languages.js';
import { outputsMatch, type RunJob, type RunResult, type TestOutcome } from './protocol.js';
import { renderTable, runSql, tablesMatch } from './sql-judge.js';

const clip = (s: string, max = 20_000) => (s.length > max ? `${s.slice(0, max)}\n… [truncated]` : s);

function safePath(path: string): string | null {
  const clean = normalize(path).replace(/^([/\\])+/, '');
  if (!clean || clean.startsWith('..') || clean.includes('\0') || /^[a-zA-Z]:/.test(clean)) return null;
  return clean;
}

function statusOf(step: StepResult): TestOutcome['status'] | null {
  if (step.timedOut) return 'timeout';
  if (step.memoryExceeded) return 'memory';
  if (step.outputExceeded) return 'error';
  if (step.exitCode !== 0) return 'error';
  return null;
}

export class CodeExecutor {
  constructor(private readonly driver: RunnerDriver) {}

  async execute(job: RunJob): Promise<RunResult> {
    const started = Date.now();
    const base: Omit<RunResult, 'status' | 'tests'> = { id: job.id, driver: this.driver.name, compile: null, timeMs: 0, memoryKb: null };

    if (job.language === 'sql') return this.executeSql(job, started);

    const spec = languageById(job.language);
    if (!spec || !this.driver.languages().includes(spec.id)) {
      return { ...base, status: 'unsupported', tests: [], message: `${spec?.label ?? job.language} is not available on this runner` };
    }

    const dir = await mkdtemp(join(tmpdir(), 'zinx-run-'));
    const scrub = (text: string) => text.replaceAll(`${dir}/`, '').replaceAll('/workspace/', '').replaceAll(dir, '.');
    try {
      let entry = spec.file;
      for (const f of job.files) {
        const rel = safePath(f.path);
        if (!rel) return { ...base, status: 'error', tests: [], message: `Invalid file path: ${f.path}` };
        await mkdir(join(dir, dirname(rel)), { recursive: true });
        await writeFile(join(dir, rel), f.content, 'utf8');
      }
      const requested = job.entry ? safePath(job.entry) : null;
      if (requested) entry = requested;
      else if (job.files.length === 1 && job.files[0]) entry = safePath(job.files[0].path) ?? spec.file;
      if (spec.id === 'java' && !entry.endsWith('Main.java')) {
        const main = job.files.find((f) => /public\s+class\s+Main\b/.test(f.content));
        if (main) entry = safePath(main.path) ?? entry;
      }

      let compile: RunResult['compile'] = null;
      if (spec.compile) {
        const step = await this.driver.step(spec, spec.compile, dir, entry, '', job.limits, 'compile');
        compile = { stdout: clip(scrub(step.stdout)), stderr: clip(scrub(step.stderr)), exitCode: step.exitCode };
        if (step.timedOut || step.exitCode !== 0) {
          return { ...base, compile, status: 'compile_error', tests: [], timeMs: Date.now() - started, message: step.timedOut ? 'Compilation timed out' : 'Compilation failed' };
        }
      }

      const tests: TestOutcome[] = [];
      const cases = job.tests.length ? job.tests : [{ id: 'run', input: '', expected: null, hidden: false }];
      let peak: number | null = null;
      for (const t of cases) {
        const step = await this.driver.step(spec, spec.run, dir, entry, t.input, job.limits, 'run');
        if (step.memoryKb !== null) peak = Math.max(peak ?? 0, step.memoryKb);
        const failure = statusOf(step);
        const expected = t.expected ?? null;
        const status: TestOutcome['status'] =
          failure ?? (expected === null ? 'ran' : outputsMatch(step.stdout, expected, job.compareMode) ? 'passed' : 'failed');
        tests.push({
          id: t.id,
          status,
          stdout: clip(step.stdout),
          stderr: clip(scrub(step.outputExceeded ? `${step.stderr}\nOutput limit of ${job.limits.outputKb} KB exceeded` : step.stderr)),
          exitCode: step.exitCode,
          timeMs: step.timeMs,
          memoryKb: step.memoryKb,
          expected,
          hidden: t.hidden ?? false,
        });
      }
      const worst = tests.find((t) => t.status === 'timeout')
        ? 'timeout'
        : tests.find((t) => t.status === 'error' || t.status === 'memory')
          ? 'runtime_error'
          : 'ok';
      return { ...base, compile, status: worst, tests, timeMs: Date.now() - started, memoryKb: peak };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async executeSql(job: RunJob, started: number): Promise<RunResult> {
    const query = job.files.map((f) => f.content).join('\n');
    const sql = job.sql ?? { schema: '', seed: '' };
    const run = await runSql({ schema: sql.schema, seed: sql.seed, query, expectedQuery: sql.expectedQuery, timeMs: job.limits.timeMs });
    const base = { id: job.id, driver: 'sqljs', compile: null, memoryKb: null, timeMs: Date.now() - started };
    if (!run.ok) {
      return {
        ...base,
        status: 'runtime_error',
        tests: [{ id: 'sql', status: 'error', stdout: '', stderr: run.error, exitCode: 1, timeMs: run.timeMs, memoryKb: null }],
      };
    }
    const status: TestOutcome['status'] = run.expected ? (tablesMatch(run.table, run.expected, sql.orderMatters ?? false) ? 'passed' : 'failed') : 'ran';
    return {
      ...base,
      status: 'ok',
      tests: [
        {
          id: 'sql',
          status,
          stdout: clip(renderTable(run.table)),
          stderr: '',
          exitCode: 0,
          timeMs: run.timeMs,
          memoryKb: null,
          table: run.table,
          expected: run.expected ? clip(renderTable(run.expected)) : null,
        },
      ],
    };
  }
}
