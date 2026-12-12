import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, chownSync, closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from '../protocol.ts';
import { readJson, writeJsonAtomic } from './file-store.ts';
import { bootId } from './ops.ts';
import type { Paths } from './paths.ts';

/**
 * A command started with `theseus run`. It is written to disk, so when a resize ends the process
 * the agent can start it again on the new machine. That is the only way a plain command survives.
 *
 * Two folders are involved. Anyone may drop a file in the spool (it is sticky and world-writable,
 * like /tmp). Only the agent writes in the jobs folder. The agent runs as root, so it must never
 * write to a path a user can redirect, and it reads spool files without following links.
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
  /** Who dropped the job in the spool. The job runs as this user. */
  uid: number;
  gid: number;
  logFile: string;
}

/** What `theseus run` drops in the spool. */
export interface JobSubmission {
  kind: 'job';
  id: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  minMemoryGB: number | null;
  retry: boolean;
  shrinkAfter: boolean;
  /** Set when the command already runs in the foreground of the shell that submitted it. */
  running?: { pid: number; bootId: string };
}

/** Dropped in the spool when a foreground job ends. */
export interface JobDone {
  kind: 'job-done';
  id: string;
  exitCode: number;
}

export const MAX_ATTEMPTS = 3;
const JOB_ID = /^job_[0-9a-f]{16}$/;
const MAX_SPOOL_BYTES = 64 * 1024;

/** Variables worth keeping for a re-run. Everything else must be named with --env, so secrets are not written to disk by accident. */
const KEEP_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'NODE_OPTIONS', 'CI'];

export function jobsDir(paths: Paths): string {
  return join(paths.stateDir, 'jobs');
}

export function spoolDir(paths: Paths): string {
  return join(paths.stateDir, 'spool');
}

export function logFileOf(paths: Paths, id: string): string {
  return join(jobsDir(paths), id + '.log');
}

/** Create both folders with the right modes. The agent calls this at boot, and so does setup. */
export function ensureJobDirs(paths: Paths): void {
  mkdirSync(jobsDir(paths), { recursive: true });
  mkdirSync(spoolDir(paths), { recursive: true });
  if (process.getuid?.() === 0) {
    chmodSync(jobsDir(paths), 0o755);
    chmodSync(spoolDir(paths), 0o1777);
  }
}

/** Write a new file in the spool. Fails if the name exists, and never writes through a link. */
export function writeSpool(paths: Paths, name: string, value: unknown): void {
  const fd = openSync(join(spoolDir(paths), name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    writeSync(fd, JSON.stringify(value));
  } finally {
    closeSync(fd);
  }
}

export interface SpoolEntry {
  name: string;
  uid: number;
  gid: number;
  value: unknown;
}

/** Read and remove everything in the spool. Links, folders, oversized files and bad JSON are dropped. */
export function drainSpool(paths: Paths): SpoolEntry[] {
  let names: string[];
  try {
    names = readdirSync(spoolDir(paths)).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const out: SpoolEntry[] = [];
  for (const name of names) {
    const file = join(spoolDir(paths), name);
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (st.isFile() && st.size <= MAX_SPOOL_BYTES) {
          const buf = Buffer.alloc(st.size);
          readSync(fd, buf, 0, st.size, 0);
          out.push({ name, uid: st.uid, gid: st.gid, value: JSON.parse(buf.toString('utf8')) });
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // A link, something unreadable, or not JSON: ignore it.
    }
    rmSync(file, { force: true, recursive: false });
  }
  return out;
}

export function newSubmission(init: { argv: string[]; cwd: string; minMemoryGB?: number | null; retry?: boolean; shrinkAfter?: boolean; keepEnv?: string[]; running?: { pid: number; bootId: string } }): JobSubmission {
  const env: Record<string, string> = {};
  for (const key of [...KEEP_ENV, ...(init.keepEnv ?? [])]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return {
    kind: 'job',
    id: newId('job'),
    argv: init.argv,
    cwd: init.cwd,
    env,
    minMemoryGB: init.minMemoryGB ?? null,
    retry: init.retry !== false,
    shrinkAfter: init.shrinkAfter !== false,
    running: init.running,
  };
}

/** `theseus run`: hand a job to the agent. Returns its id and where the output will be. */
export function submitJob(paths: Paths, submission: JobSubmission): { id: string; logFile: string } {
  writeSpool(paths, submission.id + '.json', submission);
  return { id: submission.id, logFile: logFileOf(paths, submission.id) };
}

export function submitDone(paths: Paths, id: string, exitCode: number): void {
  const done: JobDone = { kind: 'job-done', id, exitCode };
  writeSpool(paths, 'done_' + id.slice(4) + '_' + Date.now() + '.json', done);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.length <= 4096 && v.every((x) => typeof x === 'string');
}

/** The agent's side: check a submission and make it a job. Returns null when it is not acceptable. */
export function acceptJob(paths: Paths, entry: SpoolEntry): Job | null {
  const s = entry.value as Partial<JobSubmission>;
  if (s?.kind !== 'job' || typeof s.id !== 'string' || !JOB_ID.test(s.id) || !isStringArray(s.argv) || typeof s.cwd !== 'string') return null;
  if (readJson<Job>(join(jobsDir(paths), s.id + '.json'))) return null; // ids are not reused
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.env ?? {})) if (typeof v === 'string') env[k] = v;
  const running = s.running && typeof s.running.pid === 'number' && typeof s.running.bootId === 'string' ? s.running : null;
  const job: Job = {
    id: s.id,
    argv: s.argv,
    cwd: s.cwd,
    env,
    minMemoryGB: typeof s.minMemoryGB === 'number' && s.minMemoryGB > 0 ? s.minMemoryGB : null,
    retry: s.retry !== false,
    shrinkAfter: s.shrinkAfter !== false,
    originalSize: null,
    state: running ? 'running' : 'queued',
    attempts: running ? 1 : 0,
    createdAt: Date.now(),
    startedAt: running ? Date.now() : null,
    finishedAt: null,
    exitCode: null,
    pid: running ? running.pid : null,
    bootId: running ? running.bootId : null,
    uid: entry.uid,
    gid: entry.gid,
    logFile: logFileOf(paths, s.id),
  };
  // The log belongs to the job's user. It is created here, in a folder only the agent writes to.
  const fd = openSync(job.logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  closeSync(fd);
  if (process.getuid?.() === 0) chownSync(job.logFile, job.uid, job.gid);
  saveJob(paths, job);
  return job;
}

export function saveJob(paths: Paths, job: Job): void {
  const file = join(jobsDir(paths), job.id + '.json');
  // Readable by the job's own group and nobody else: the saved environment may hold secrets.
  writeJsonAtomic(file, job, 0o640);
  if (process.getuid?.() === 0) chownSync(file, 0, job.gid);
}

export function listJobs(paths: Paths): Job[] {
  let names: string[];
  try {
    names = readdirSync(jobsDir(paths));
  } catch {
    return [];
  }
  const out: Job[] = [];
  for (const name of names.filter((n) => /^job_[0-9a-f]{16}\.json$/.test(n)).sort()) {
    const job = readJson<Job>(join(jobsDir(paths), name));
    if (job && isStringArray(job.argv) && JOB_ID.test(job.id)) out.push(job);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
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

/** Start a job in the background as its own user, output appended to its log file. */
export function startJob(paths: Paths, job: Job, onExit: (job: Job) => void): ChildProcess {
  const out = openSync(job.logFile, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  const asUser = process.getuid?.() === 0 && job.uid !== 0;
  const [cmd, ...args] = job.argv as [string, ...string[]];
  const child = spawn(cmd, args, {
    cwd: job.cwd,
    env: { ...job.env, THESEUS_JOB_ID: job.id, THESEUS_JOB_ATTEMPT: String(job.attempts + 1) },
    stdio: ['ignore', out, out],
    detached: true,
    ...(asUser ? { uid: job.uid, gid: job.gid } : {}),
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
  let ended = false;
  const once = (code: number | null): void => {
    if (ended) return;
    ended = true;
    finish(code);
  };
  child.on('error', () => once(127));
  child.on('exit', (code, signal) => once(code ?? (signal ? 128 : 1)));
  return child;
}
