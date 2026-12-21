/**
 * Running git (and other helpers) for the writers: the ref cache, the merge
 * poller and the clone-update CLI. One process at `nice -n 10`, spawned without
 * a shell, in its own process group so a kill reaches git's helpers; and the
 * The git environment: no user or system config, no prompt, and the auth
 * header only for an https server.
 */

import { spawn } from 'node:child_process';
import { scrub } from './github/common.js';

export interface RunOptions {
  env: Record<string, string>;
  cwd?: string;
  /** Abort = TERM now, KILL `killGraceMs` later. */
  signal?: AbortSignal;
  /** Default 10 s. */
  killGraceMs?: number;
  /** Characters of each of stdout and stderr kept (default 64 KiB); output past it is dropped. */
  outCap?: number;
}
export interface RunResult { code: number | null; stdout: string; stderr: string }
export type RunFn = (cmd: string, args: string[], opts: RunOptions) => Promise<RunResult>;

const OUT_CAP = 64 * 1024;

/** `nice -n 10 <cmd> <args>` through spawn (no shell), in its own process group so the kill reaches git's helpers. */
export const runNice: RunFn = (cmd, args, opts) => new Promise<RunResult>((resolve) => {
  let stdout = '';
  let stderr = '';
  let settled = false;
  let killTimer: NodeJS.Timeout | undefined;
  const done = (code: number | null, extra = '') => {
    if (settled) return;
    settled = true;
    clearTimeout(killTimer);
    opts.signal?.removeEventListener('abort', onAbort);
    resolve({ code, stdout, stderr: stderr + extra });
  };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn('nice', ['-n', '10', cmd, ...args], { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    resolve({ code: null, stdout, stderr: `spawn failed: ${(e as Error).message}` });
    return;
  }
  const kill = (sig: NodeJS.Signals) => {
    try { process.kill(-child.pid!, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
  };
  const onAbort = () => {
    kill('SIGTERM');
    killTimer = setTimeout(() => kill('SIGKILL'), opts.killGraceMs ?? 10_000);
  };
  const cap = opts.outCap ?? OUT_CAP;
  // setEncoding decodes across chunk boundaries: a multi-byte character split between two reads stays whole.
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (d: string) => { if (stdout.length < cap) stdout += d; });
  child.stderr!.on('data', (d: string) => { if (stderr.length < cap) stderr += d; });
  child.on('error', (e) => done(null, `spawn failed: ${e.message}`));
  child.on('close', (code) => done(code));
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });
});

/** One process with a hard timeout (TERM, then KILL later); never throws on a non-zero exit. */
export async function runTimed(run: RunFn, cmd: string, args: string[], env: Record<string, string>, timeoutMs: number, cwd?: string, outCap?: number): Promise<RunResult & { timedOut: boolean }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await run(cmd, args, { env, cwd, signal: ctl.signal, outCap });
    return { ...r, timedOut: ctl.signal.aborted };
  } finally {
    clearTimeout(t);
  }
}

/**
 * The environment git runs with: no global or system config, no prompt, C
 * locale; with a token and an https server, the token goes as an auth header
 * for that server only (never in a URL or on the command line).
 */
export function gitEnv(opts: { home: string; serverUrl: string; token: string | null }): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: opts.home,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  if (opts.token && opts.serverUrl.startsWith('https:')) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = `http.${opts.serverUrl}/.extraHeader`;
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${opts.token}`).toString('base64')}`;
  }
  return env;
}

/** `text` without the token, its auth-header form, or any other secret `scrub` knows. */
export function redactToken(text: string, token: string | null): string {
  let s = text;
  if (token) {
    s = s.split(token).join('[token]');
    s = s.split(Buffer.from(`x-access-token:${token}`).toString('base64')).join('[token]');
  }
  return scrub(s).replace(/Basic [A-Za-z0-9+/=]{16,}/g, 'Basic [token]');
}
