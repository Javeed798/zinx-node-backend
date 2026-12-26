import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export type ExecRequest = {
  command: string;
  args: string[];
  cwd: string;
  stdin: string;
  timeMs: number;
  outputKb: number;
  env?: Record<string, string>;
  /** Extra process to run when the deadline passes (e.g. `docker kill`). */
  onTimeout?: () => void;
};

export type ExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timeMs: number;
  timedOut: boolean;
  outputExceeded: boolean;
};

/** Spawns a process with a wall-clock deadline and an output cap; kills the whole group on breach. */
export function execBounded(req: ExecRequest): Promise<ExecResult> {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const cap = req.outputKb * 1024;
    let stdout = '';
    let stderr = '';
    let size = 0;
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;

    const child = spawn(req.command, req.args, {
      cwd: req.cwd,
      env: req.env ?? { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const kill = () => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      req.onTimeout?.();
      kill();
    }, req.timeMs);

    const take = (chunk: Buffer, into: 'out' | 'err') => {
      if (outputExceeded) return;
      size += chunk.length;
      if (size > cap) {
        outputExceeded = true;
        kill();
        return;
      }
      if (into === 'out') stdout += chunk.toString('utf8');
      else stderr += chunk.toString('utf8');
    };
    child.stdout.on('data', (c: Buffer) => take(c, 'out'));
    child.stderr.on('data', (c: Buffer) => take(c, 'err'));
    child.stdin.on('error', () => undefined);

    const finish = (exitCode: number | null, signal: string | null, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const timeMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
      resolve({
        stdout,
        stderr: extraErr ? `${stderr}${stderr ? '\n' : ''}${extraErr}` : stderr,
        exitCode,
        signal,
        timeMs,
        timedOut,
        outputExceeded,
      });
    };
    child.on('error', (err) => finish(null, null, err.message));
    child.on('close', (code, signal) => finish(code, signal));

    child.stdin.end(req.stdin);
  });
}

const whichCache = new Map<string, boolean>();

export function onPath(binary: string): boolean {
  const hit = whichCache.get(binary);
  if (hit !== undefined) return hit;
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':');
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  const found = dirs.some((d) => exts.some((e) => d && existsSync(`${d}/${binary}${e}`)));
  whichCache.set(binary, found);
  return found;
}
