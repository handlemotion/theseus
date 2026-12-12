import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type HookEvent = 'checkpoint' | 'resume' | 'abort';

export interface HookRun {
  name: string;
  code: number | null;
  ms: number;
  timedOut: boolean;
}

export interface HookResult {
  ran: number;
  failed: number;
  /** A checkpoint hook exited with 75: "not now". */
  veto: boolean;
  runs: HookRun[];
}

export interface RunHooksOptions {
  /** Seconds one script may take. */
  hookSec: number;
  /** Seconds all scripts together may take. */
  totalSec: number;
  log?: (line: string) => void;
}

/** Exit code a checkpoint hook uses to say "do not resize now" (EX_TEMPFAIL). */
export const VETO_EXIT_CODE = 75;

function homeOf(uid: number): string | null {
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const f = line.split(':');
      if (Number(f[2]) === uid && f[5]) return f[5];
    }
  } catch {
    // No passwd file to read.
  }
  return null;
}

export function listHooks(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => !n.startsWith('.') && !n.endsWith('.disabled') && !/^readme/i.test(n))
    .filter((n) => {
      try {
        const st = statSync(join(dir, n));
        return st.isFile() && (st.mode & 0o111) !== 0;
      } catch {
        return false;
      }
    })
    .sort();
}

/**
 * Run every executable in <hooksDir>/<event>.d, in name order, one after the other.
 * A script owned by a normal user runs as that user, not as root.
 */
export async function runHooks(hooksDir: string, event: HookEvent, env: Record<string, string>, options: RunHooksOptions): Promise<HookResult> {
  const dir = join(hooksDir, event + '.d');
  const result: HookResult = { ran: 0, failed: 0, veto: false, runs: [] };
  const deadline = Date.now() + options.totalSec * 1000;
  for (const name of listHooks(dir)) {
    const left = deadline - Date.now();
    if (left <= 0) {
      options.log?.('hook ' + event + '/' + name + ' skipped: out of time');
      result.failed += 1;
      result.runs.push({ name, code: null, ms: 0, timedOut: true });
      continue;
    }
    const file = join(dir, name);
    const st = statSync(file);
    const asUser = process.getuid?.() === 0 && st.uid !== 0;
    const home = asUser ? homeOf(st.uid) : null;
    const started = Date.now();
    const run = await new Promise<HookRun>((resolve) => {
      const child = spawn(file, [], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(home ? { HOME: home } : {}), ...env, THESEUS_EVENT: event },
        ...(asUser ? { uid: st.uid, gid: st.gid } : {}),
        ...(home ? { cwd: home } : {}),
        // Its own process group, so a hook that hangs can be killed together with what it started.
        detached: true,
      });
      const killGroup = (signal: NodeJS.Signals): void => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          // Already gone.
        }
      };
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), 2000).unref();
      }, Math.min(options.hookSec * 1000, left));
      const tail = (chunk: Buffer): void => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (line.trim()) options.log?.('[' + event + '/' + name + '] ' + line.slice(0, 500));
        }
      };
      child.stdout.on('data', tail);
      child.stderr.on('data', tail);
      child.on('error', (err) => {
        clearTimeout(timer);
        options.log?.('hook ' + event + '/' + name + ' did not start: ' + err.message);
        resolve({ name, code: null, ms: Date.now() - started, timedOut: false });
      });
      // "exit", not "close": a hook may leave a server running in the background that keeps the
      // output pipe open, and the runner must not wait for that server to end.
      child.on('exit', (code) => {
        clearTimeout(timer);
        (child.stdout as unknown as { unref?: () => void }).unref?.();
        (child.stderr as unknown as { unref?: () => void }).unref?.();
        resolve({ name, code, ms: Date.now() - started, timedOut });
      });
    });
    result.ran += 1;
    result.runs.push(run);
    if (event === 'checkpoint' && run.code === VETO_EXIT_CODE) result.veto = true;
    else if (run.code !== 0) result.failed += 1;
  }
  return result;
}
