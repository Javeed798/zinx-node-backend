import { randomUUID } from 'node:crypto';
import { chmod, readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import { execBounded, onPath, type ExecResult } from './exec.js';
import { LANGUAGES, type LanguageSpec } from './languages.js';
import type { RunLimits } from './protocol.js';

export type StepResult = ExecResult & { memoryKb: number | null; memoryExceeded: boolean };

export interface RunnerDriver {
  readonly name: string;
  init(): Promise<void>;
  languages(): string[];
  /** `argv` still contains `{dir}` / `{file}` placeholders. */
  step(spec: LanguageSpec, argv: string[], dir: string, file: string, stdin: string, limits: RunLimits, phase: 'compile' | 'run'): Promise<StepResult>;
}

const subst = (argv: string[], dir: string, file: string) => argv.map((a) => a.replaceAll('{dir}', dir).replaceAll('{file}', file));

const MAC_TIME_RE = /\n?\s*[\d.]+ real\s+[\d.]+ user\s+[\d.]+ sys[\s\S]*$/;

/**
 * Runs code as a plain child process. Intended for local development only: it caps
 * wall-clock time, output and (on Linux) address space, but offers no filesystem or
 * network isolation. Production should use the docker driver.
 */
export class ProcessDriver implements RunnerDriver {
  readonly name = 'process';
  private readonly hasTime = existsSync('/usr/bin/time');

  async init(): Promise<void> {}

  languages(): string[] {
    return LANGUAGES.filter((l) => l.id !== 'sql' && l.requires.every(onPath)).map((l) => l.id);
  }

  async step(spec: LanguageSpec, argv: string[], dir: string, file: string, stdin: string, limits: RunLimits, phase: 'compile' | 'run'): Promise<StepResult> {
    let args = subst(argv, dir, `${dir}/${file}`);
    if (spec.id === 'java' && phase === 'run') args = [args[0] ?? 'java', `-Xmx${limits.memoryMb}m`, ...args.slice(1)];
    const memFile = `${dir}/.mem-${randomUUID()}`;
    let command = args[0] ?? '';
    let rest = args.slice(1);

    if (process.platform === 'linux') {
      const timePrefix = this.hasTime ? ['/usr/bin/time', '-f', '%M', '-o', memFile] : [];
      const vm = phase === 'run' && spec.id !== 'java' && spec.id !== 'javascript' && spec.id !== 'typescript' ? `ulimit -v ${limits.memoryMb * 1024 * 2};` : '';
      rest = ['-c', `${vm} ulimit -f 20480; exec "$@"`, 'sh', ...timePrefix, command, ...rest];
      command = 'sh';
    } else if (process.platform === 'darwin' && this.hasTime && phase === 'run') {
      rest = ['-l', command, ...rest];
      command = '/usr/bin/time';
    }

    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: dir,
      TMPDIR: dir,
      LANG: 'C.UTF-8',
      GOCACHE: `${dir}/.gocache`,
      NODE_OPTIONS: phase === 'run' && (spec.id === 'javascript' || spec.id === 'typescript') ? `--max-old-space-size=${limits.memoryMb}` : '',
    };

    const res = await execBounded({
      command,
      args: rest,
      cwd: dir,
      stdin,
      timeMs: phase === 'compile' ? Math.max(15_000, limits.timeMs * 3) : limits.timeMs,
      outputKb: limits.outputKb,
      env,
    });

    let memoryKb: number | null = null;
    if (process.platform === 'linux' && this.hasTime) {
      const raw = await readFile(memFile, 'utf8').catch(() => '');
      const n = Number(raw.trim().split('\n').pop());
      if (Number.isFinite(n) && n > 0) memoryKb = n;
      await rm(memFile, { force: true }).catch(() => undefined);
    } else if (process.platform === 'darwin' && this.hasTime && phase === 'run') {
      const match = res.stderr.match(MAC_TIME_RE);
      if (match) {
        const rss = match[0].match(/(\d+)\s+maximum resident set size/);
        if (rss?.[1]) memoryKb = Math.round(Number(rss[1]) / 1024);
        res.stderr = res.stderr.slice(0, match.index ?? res.stderr.length);
      }
    }
    const memoryExceeded = memoryKb !== null && memoryKb > limits.memoryMb * 1024;
    return { ...res, memoryKb, memoryExceeded };
  }
}

const execFileAsync = promisify(execFile);

/**
 * Runs every step in a throwaway container: no network, read-only root, dropped
 * capabilities, unprivileged user, pid/memory/cpu limits.
 */
export class DockerDriver implements RunnerDriver {
  readonly name = 'docker';
  private ready = false;

  constructor(private readonly binary = process.env.CODE_RUNNER_DOCKER_BIN ?? 'docker') {}

  async init(): Promise<void> {
    try {
      await execFileAsync(this.binary, ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 });
      this.ready = true;
    } catch {
      this.ready = false;
    }
  }

  languages(): string[] {
    if (!this.ready) return [];
    return LANGUAGES.filter((l) => l.image).map((l) => l.id);
  }

  async step(spec: LanguageSpec, argv: string[], dir: string, file: string, stdin: string, limits: RunLimits, phase: 'compile' | 'run'): Promise<StepResult> {
    await chmod(dir, 0o777).catch(() => undefined);
    const name = `zinx-run-${randomUUID().slice(0, 12)}`;
    const memory = phase === 'compile' ? Math.max(512, limits.memoryMb) : limits.memoryMb;
    const args = [
      'run', '--rm', '-i', '--name', name,
      '--network', 'none',
      '--memory', `${memory}m`, '--memory-swap', `${memory}m`,
      '--cpus', '1', '--pids-limit', '128',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--user', '65534:65534', '--read-only',
      '--tmpfs', '/tmp:rw,exec,size=128m',
      '-v', `${dir}:/workspace:rw`, '-w', '/workspace',
      '-e', 'HOME=/tmp', '-e', 'GOCACHE=/tmp/gocache', '-e', 'LANG=C.UTF-8',
      spec.image,
      ...subst(argv, '/workspace', `/workspace/${file}`),
    ];
    const timeMs = (phase === 'compile' ? Math.max(30_000, limits.timeMs * 4) : limits.timeMs) + 1500;
    const res = await execBounded({
      command: this.binary,
      args,
      cwd: dir,
      stdin,
      timeMs,
      outputKb: limits.outputKb,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      },
      onTimeout: () => {
        execFile(this.binary, ['kill', name], () => undefined);
      },
    });
    const memoryExceeded = res.exitCode === 137 && !res.timedOut;
    return { ...res, memoryKb: null, memoryExceeded };
  }
}
