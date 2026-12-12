import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Policy } from '../policy.ts';
import { readJson, writeJsonAtomic } from './file-store.ts';
import { thawGroup, type FrozenGroup } from './freeze.ts';
import { runHooks, type HookResult } from './hooks.ts';
import type { Paths } from './paths.ts';

/** What the controller tells the sandbox about a resize. Arrives on stdin of `theseus hook <event>`. */
export interface OpInfo {
  opId: string;
  direction: 'grow' | 'shrink';
  from: string;
  to: string;
  reason: string;
  urgent?: boolean;
  resized?: boolean;
}

/** Written to the disk at checkpoint time, so the new machine knows a resize brought it here. */
export interface PendingOp extends OpInfo {
  bootId: string;
  checkpointAt: number;
  frozen: FrozenGroup[];
}

export interface LastOp extends PendingOp {
  resumedAt: number;
  trigger: 'controller' | 'boot';
  /** The resize did not happen and this is still the machine that took the checkpoint. */
  sameMachine?: boolean;
}

/** Changes at every boot, so it tells a new machine from a restarted agent. */
export function bootId(): string {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return 'unknown';
  }
}

const pendingFile = (paths: Paths): string => join(paths.stateDir, 'pending-op.json');
const lastFile = (paths: Paths): string => join(paths.stateDir, 'last-op.json');
const frozenFile = (paths: Paths): string => join(paths.runDir, 'frozen.json');

export function readPending(paths: Paths): PendingOp | null {
  return readJson<PendingOp>(pendingFile(paths));
}

export function readLastOp(paths: Paths): LastOp | null {
  return readJson<LastOp>(lastFile(paths));
}

export function readFrozen(paths: Paths): FrozenGroup[] {
  return readJson<FrozenGroup[]>(frozenFile(paths)) ?? [];
}

export function writeFrozen(paths: Paths, groups: FrozenGroup[]): void {
  mkdirSync(paths.runDir, { recursive: true });
  if (groups.length === 0) rmSync(frozenFile(paths), { force: true });
  else writeJsonAtomic(frozenFile(paths), groups);
}

/** SIGCONT every group theseus paused. Safe to call when nothing is paused. */
export function thawAll(paths: Paths, log: (line: string) => void): number {
  const groups = readFrozen(paths);
  for (const g of groups) {
    const ok = thawGroup(g.pgid, g.pidsOnly ? g.pids : null);
    log((ok ? 'resumed' : 'could not resume') + ' process group ' + g.pgid + ' (' + g.comms.join(', ') + ')');
  }
  writeFrozen(paths, []);
  return groups.length;
}

function hookEnv(op: OpInfo, extra: Record<string, string> = {}): Record<string, string> {
  return {
    THESEUS_OP_ID: op.opId,
    THESEUS_DIRECTION: op.direction,
    THESEUS_FROM: op.from,
    THESEUS_TO: op.to,
    THESEUS_REASON: op.reason,
    THESEUS_URGENT: op.urgent ? '1' : '0',
    ...extra,
  };
}

/** Before the stop: remember the resize on disk, run checkpoint.d, flush the disk. */
export async function hookCheckpoint(paths: Paths, policy: Policy, op: OpInfo, log: (line: string) => void): Promise<HookResult> {
  mkdirSync(paths.stateDir, { recursive: true });
  const pending: PendingOp = { ...op, bootId: bootId(), checkpointAt: Date.now(), frozen: readFrozen(paths) };
  writeJsonAtomic(pendingFile(paths), pending);
  const result = await runHooks(paths.hooksDir, 'checkpoint', hookEnv(op, { THESEUS_STATE_DIR: paths.stateDir }), {
    hookSec: policy.timeouts.hookSec,
    totalSec: policy.timeouts.checkpointSec,
    log,
  });
  // A plain boat stop saves files as they are on disk; push what is still in the page cache out first.
  spawnSync('sync', [], { timeout: 20_000 });
  return result;
}

/**
 * After the resume: run resume.d once. Both the agent (at boot) and the controller (over the
 * command API) call this; the rename below makes sure only one of them runs the hooks.
 */
export async function hookResume(
  paths: Paths,
  policy: Policy,
  info: { resized?: boolean; size?: string | null } | null,
  log: (line: string) => void,
  trigger: 'controller' | 'boot',
): Promise<HookResult & { handled: boolean; op: PendingOp | null }> {
  const claimed = pendingFile(paths) + '.claimed.' + process.pid;
  try {
    renameSync(pendingFile(paths), claimed);
  } catch {
    return { ran: 0, failed: 0, veto: false, runs: [], handled: false, op: null };
  }
  const op = readJson<PendingOp>(claimed);
  rmSync(claimed, { force: true });
  if (!op) return { ran: 0, failed: 0, veto: false, runs: [], handled: false, op: null };
  if (op.bootId === bootId()) {
    // boat handed this same machine back (the bigger size was refused, or the stop was called
    // off). Nothing was lost, so nothing is started again: let paused processes run and undo
    // what the checkpoint hooks did.
    thawAll(paths, log);
    const undone = await runHooks(paths.hooksDir, 'abort', hookEnv(op, { THESEUS_STATE_DIR: paths.stateDir }), {
      hookSec: policy.timeouts.hookSec,
      totalSec: policy.timeouts.checkpointSec,
      log,
    });
    writeJsonAtomic(lastFile(paths), { ...op, resized: false, sameMachine: true, resumedAt: Date.now(), trigger } satisfies LastOp);
    return { ...undone, handled: true, op };
  }
  const resized = info?.resized ?? (info?.size ? info.size === op.to : true);
  const result = await runHooks(
    paths.hooksDir,
    'resume',
    hookEnv(op, {
      THESEUS_STATE_DIR: paths.stateDir,
      THESEUS_RESIZED: resized ? '1' : '0',
      THESEUS_SIZE: info?.size ?? (resized ? op.to : op.from),
      THESEUS_FROZEN: JSON.stringify(op.frozen.map((g) => ({ pgid: g.pgid, cmdline: g.cmdline, cwd: g.cwd, comms: g.comms }))),
    }),
    { hookSec: policy.timeouts.hookSec, totalSec: policy.timeouts.checkpointSec, log },
  );
  const last: LastOp = { ...op, resized, resumedAt: Date.now(), trigger };
  writeJsonAtomic(lastFile(paths), last);
  return { ...result, handled: true, op };
}

/** The resize was cancelled and the machine is still the same one: undo. */
export async function hookAbort(paths: Paths, policy: Policy, log: (line: string) => void): Promise<HookResult> {
  const op = readPending(paths);
  rmSync(pendingFile(paths), { force: true });
  thawAll(paths, log);
  if (!op) return { ran: 0, failed: 0, veto: false, runs: [] };
  return runHooks(paths.hooksDir, 'abort', hookEnv(op, { THESEUS_STATE_DIR: paths.stateDir }), {
    hookSec: policy.timeouts.hookSec,
    totalSec: policy.timeouts.checkpointSec,
    log,
  });
}
