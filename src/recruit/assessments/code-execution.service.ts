import { createHash, randomUUID } from 'node:crypto';

import { RateLimitError } from '../../errors/rate-limit-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { json } from '../common.js';
import { publicLanguages } from '../runner/languages.js';
import type { CompareMode, RunResult, RunTest, TestOutcome } from '../runner/protocol.js';
import type { CodeRunnerClient } from '../runner/runner-client.js';

export type CodingConfig = {
  starterCode?: Record<string, string>;
  testCases?: { id: string; input: string; expected: string; hidden?: boolean; weight?: number; label?: string | null }[];
  allowedLanguages?: string[];
  timeLimitMs?: number;
  memoryLimitMb?: number;
  compareMode?: CompareMode;
  examples?: unknown[];
  constraints?: string | null;
  inputFormat?: string | null;
  outputFormat?: string | null;
  expectedComplexity?: string | null;
  evaluationCriteria?: string | null;
};

export type SqlConfig = { schema: string; seed?: string; expectedQuery?: string; orderMatters?: boolean };

export type RunnableQuestion = {
  id: string;
  type: string;
  coding: CodingConfig | null;
  sqlConfig: SqlConfig | null;
};

export type RunRequest = {
  language: string;
  files: { path: string; content: string }[];
  entry?: string | null;
  stdin?: string;
  mode: 'run' | 'test' | 'submit';
  customTests?: { input: string; expected?: string }[];
};

export type RunContext = {
  workspaceId: string;
  actorType: 'user' | 'candidate' | 'system';
  actorId: string | null;
  interviewId?: string | null;
  inviteId?: string | null;
  sessionId?: string | null;
  /** Candidates never see hidden test data or the reference SQL result. */
  audience: 'staff' | 'candidate';
};

export type ExecutionSummary = {
  executionId: string;
  status: RunResult['status'];
  driver: string;
  message: string | null;
  compile: RunResult['compile'];
  timeMs: number;
  memoryKb: number | null;
  passed: number;
  total: number;
  weightedPassed: number;
  weightedTotal: number;
  tests: (TestOutcome & { label?: string | null; weight?: number })[];
};

const WINDOW_MS = 60_000;

/** Same result with hidden-test data and reference outputs removed. */
export function redactForCandidate(summary: ExecutionSummary): ExecutionSummary {
  return {
    ...summary,
    tests: summary.tests.map((t) =>
      t.hidden
        ? { ...t, stdout: '', stderr: t.status === 'error' ? 'Runtime error on a hidden test' : '', expected: null, table: null }
        : t.table
          ? { ...t, expected: null }
          : t,
    ),
  };
}

export class CodeExecutionService {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly runner: CodeRunnerClient,
  ) {}

  async languages() {
    const status = await this.runner.status();
    return {
      online: Boolean(status),
      driver: status?.driver ?? null,
      languages: publicLanguages(status?.languages),
    };
  }

  private throttle(key: string, max: number) {
    const now = Date.now();
    const hits = (this.buckets.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (hits.length >= max) throw new RateLimitError('CODE_RUN_RATE_LIMITED', 'Too many code runs — wait a moment and try again');
    hits.push(now);
    this.buckets.set(key, hits);
    if (this.buckets.size > 5000) {
      for (const [k, v] of this.buckets) if (!v.some((t) => now - t < WINDOW_MS)) this.buckets.delete(k);
    }
  }

  async execute(ctx: RunContext, req: RunRequest, question: RunnableQuestion | null): Promise<ExecutionSummary> {
    this.throttle(`${ctx.actorType}:${ctx.actorId ?? ctx.inviteId ?? 'anon'}`, ctx.audience === 'candidate' ? 20 : 40);
    const coding = question?.coding ?? null;
    if (coding?.allowedLanguages?.length && !coding.allowedLanguages.includes(req.language)) {
      throw new ValidationError({ language: `Allowed languages: ${coding.allowedLanguages.join(', ')}` });
    }
    const size = req.files.reduce((n, f) => n + f.content.length, 0);
    if (size > 500_000) throw new ValidationError({ files: 'Source is too large' });

    const defined = coding?.testCases ?? [];
    const custom: RunTest[] = (req.customTests ?? []).map((t, i) => ({ id: `custom-${i + 1}`, input: t.input, expected: t.expected ?? null, hidden: false }));
    let tests: RunTest[];
    if (req.mode === 'run') tests = custom.length ? custom : [{ id: 'stdin', input: req.stdin ?? '', expected: null, hidden: false }];
    else if (req.mode === 'test') tests = [...defined.filter((t) => !t.hidden).map((t) => ({ id: t.id, input: t.input, expected: t.expected, hidden: false })), ...custom];
    else tests = defined.map((t) => ({ id: t.id, input: t.input, expected: t.expected, hidden: t.hidden ?? false }));
    if (req.language !== 'sql' && req.mode !== 'run' && !tests.length) {
      throw new ValidationError({ tests: 'This question has no test cases to run' });
    }

    const sqlConfig = req.language === 'sql' ? question?.sqlConfig ?? null : null;
    if (req.language === 'sql' && !sqlConfig) throw new ValidationError({ language: 'SQL can only be run against a SQL question' });

    const result = await this.runner.run({
      language: req.language,
      files: req.files,
      entry: req.entry ?? null,
      tests: req.language === 'sql' ? [] : tests,
      compareMode: coding?.compareMode ?? 'trim',
      limits: {
        timeMs: Math.min(coding?.timeLimitMs ?? 3000, 20_000),
        memoryMb: Math.min(coding?.memoryLimitMb ?? 256, 1024),
        outputKb: 256,
      },
      sql: sqlConfig
        ? {
            schema: sqlConfig.schema,
            seed: sqlConfig.seed ?? '',
            expectedQuery: req.mode === 'run' ? null : (sqlConfig.expectedQuery ?? null),
            orderMatters: sqlConfig.orderMatters ?? false,
          }
        : null,
    });

    const weights = new Map(defined.map((t) => [t.id, { weight: t.weight ?? 1, label: t.label ?? null }]));
    const graded = result.tests.filter((t) => t.status !== 'ran');
    const passed = graded.filter((t) => t.status === 'passed').length;
    let weightedPassed = 0;
    let weightedTotal = 0;
    for (const t of graded) {
      const w = weights.get(t.id)?.weight ?? 1;
      weightedTotal += w;
      if (t.status === 'passed') weightedPassed += w;
    }

    const visible = result.tests.map((t) => {
      const meta = weights.get(t.id);
      const base = { ...t, label: meta?.label ?? null, weight: meta?.weight ?? 1 };
      if (ctx.audience === 'candidate' && (t.hidden || req.language === 'sql')) {
        return t.hidden ? { ...base, stdout: '', stderr: t.status === 'error' ? 'Runtime error on a hidden test' : '', expected: null } : { ...base, expected: null };
      }
      return base;
    });

    const executionId = randomUUID();
    await this.sql.run((tx) =>
      tx.query(
        `INSERT INTO ats_code_executions
           (id, workspace_id, session_id, interview_id, invite_id, question_id, actor_type, actor_id, language, mode, status,
            exit_code, stdout, stderr, time_ms, memory_kb, passed, total, test_results, code_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [
          executionId,
          ctx.workspaceId,
          ctx.sessionId ?? null,
          ctx.interviewId ?? null,
          ctx.inviteId ?? null,
          question?.id ?? null,
          ctx.actorType,
          ctx.actorId,
          req.language,
          req.mode,
          result.status,
          result.tests[0]?.exitCode ?? result.compile?.exitCode ?? null,
          (result.tests[0]?.stdout ?? '').slice(0, 20_000),
          (result.compile?.stderr || result.tests[0]?.stderr || result.message || '').slice(0, 20_000),
          result.timeMs,
          result.memoryKb,
          passed,
          graded.length,
          json(result.tests.map((t) => ({ id: t.id, status: t.status, timeMs: t.timeMs, memoryKb: t.memoryKb, hidden: t.hidden ?? false }))),
          createHash('sha256').update(JSON.stringify(req.files)).digest('hex'),
        ],
      ),
    );

    return {
      executionId,
      status: result.status,
      driver: result.driver,
      message: result.message ?? null,
      compile: result.compile,
      timeMs: result.timeMs,
      memoryKb: result.memoryKb,
      passed,
      total: graded.length,
      weightedPassed,
      weightedTotal,
      tests: visible,
    };
  }
}
