import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from '../protocol.ts';
import { readJson, writeJsonAtomic } from './file-store.ts';
import { bootId } from './ops.ts';
import type { Paths } from './paths.ts';

/**
 * A command started with `theseus run`. It is written to disk, so when a resize ends the process
 * the agent can start it again on the new machine. That is the only way a plain command survives.
 */
export interface Job {
  id: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  minMemoryGB: number | null;
  retry: boolean;
  shrinkAfter: boolean;
  /** The size to go back to when the job ends, when it asked for a grow. */
  originalSize: string | null;
  state: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  pid: number | null;
  bootId: string | null;
  logFile: string;
}

export const MAX_ATTEMPTS = 3;

/** Variables worth keeping for a re-run. Everything else must be named with --env, so secrets are not written to disk by accident. */
const KEEP_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'NODE_OPTIONS', 'CI'];

export function jobsDir(paths: Paths): string {
  return join(paths.stateDir, 'jobs');
}

export function ensureJobsDir(paths: Paths): void {
  const dir = jobsDir(paths);
  mkdirSync(dir, { recursive: true });
  // Sticky and world-writable like /tmp: any user of the box may queue a job, nobody may touch another's.
  if (process.getuid?.() === 0) chmodSync(dir, 0o1777);
}

export function createJob(paths: Paths, init: { argv: string[]; cwd: string; minMemoryGB?: number | null; retry?: boolean; shrinkAfter?: boolean; keepEnv?: string[]; state?: Job['state'] }): Job {
  const id = newId('job');
  const env: Record<string, string> = {};
  for (const key of [...KEEP_ENV, ...(init.keepEnv ?? [])]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const job: Job = {
    id,
    argv: init.argv,
    cwd: init.cwd,
    env,
    minMemoryGB: init.minMemoryGB ?? null,
    retry: init.retry !== false,
    shrinkAfter: init.shrinkAfter !== false,
    originalSize: null,
    state: init.state ?? 'queued',
    attempts: 0,
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    pid: null,
    bootId: null,
    logFile: join(jobsDir(paths), id + '.log'),
  };
  saveJob(paths, job);
  return job;
}

export function saveJob(paths: Paths, job: Job): void {
  writeJsonAtomic(join(jobsDir(paths), job.id + '.json'), job, 0o600);
}

export function listJobs(paths: Paths): { job: Job; uid: number; gid: number }[] {
  let names: string[];
  try {
    names = readdirSync(jobsDir(paths));
  } catch {
    return [];
  }
  const out: { job: Job; uid: number; gid: number }[] = [];
  for (const name of names.filter((n) => /^job_[0-9a-f]+\.json$/.test(n)).sort()) {
    const file = join(jobsDir(paths), name);
    const job = readJson<Job>(file);
    if (!job || !Array.isArray(job.argv) || job.argv.length === 0) continue;
    try {
      const st = statSync(file);
      // Whoever owns the file is who the job runs as. A user cannot make the agent run something as root.
      out.push({ job, uid: st.uid, gid: st.gid });
    } catch {
      // Removed in the meantime.
    }
  }
  return out;
}

export function pidAlive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** True when the job was running and its process is gone: a resize, a crash or a kill ended it. */
export function wasInterrupted(job: Job): boolean {
  return job.state === 'running' && (job.bootId !== bootId() || !pidAlive(job.pid));
}

/** Start a job in the background, output appended to its log file. Returns the child. */
export function startJob(paths: Paths, job: Job, owner: { uid: number; gid: number }, onExit: (job: Job) => void): ChildProcess {
  const out = openSync(job.logFile, 'a', 0o644);
  const asUser = process.getuid?.() === 0 && owner.uid !== 0;
  const [cmd, ...args] = job.argv as [string, ...string[]];
  const child = spawn(cmd, args, {
    cwd: job.cwd,
    env: { ...job.env, THESEUS_JOB_ID: job.id, THESEUS_JOB_ATTEMPT: String(job.attempts + 1) },
    stdio: ['ignore', out, out],
    detached: true,
    ...(asUser ? { uid: owner.uid, gid: owner.gid } : {}),
  });
  closeSync(out);
  job.state = 'running';
  job.attempts += 1;
  job.startedAt = Date.now();
  job.pid = child.pid ?? null;
  job.bootId = bootId();
  saveJob(paths, job);
  const finish = (code: number | null): void => {
    job.state = code === 0 ? 'done' : 'failed';
    job.exitCode = code;
    job.finishedAt = Date.now();
    job.pid = null;
    saveJob(paths, job);
    onExit(job);
  };
  child.on('error', () => finish(127));
  child.on('exit', (code, signal) => finish(code ?? (signal ? 128 : 1)));
  return child;
}
