import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  comm: string;
  state: string;
  rssKb: number;
  /** Base names of the first two words of the command line, when they could be read. */
  argv?: string[];
}

const PAGE_KB = 4;

/** Parses /proc/<pid>/stat. The name is in brackets and may itself contain spaces and brackets. */
export function parseProcStat(text: string): ProcInfo | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 2).trim().split(/\s+/);
  // After the name: state ppid pgrp session ... ; rss is field 24 of the file, so index 21 here.
  const state = rest[0] ?? '?';
  const ppid = Number(rest[1]);
  const pgid = Number(rest[2]);
  const rssPages = Number(rest[21]);
  if (!Number.isFinite(pid) || !Number.isFinite(pgid)) return null;
  return { pid, ppid, pgid, comm: text.slice(open + 1, close), state, rssKb: (Number.isFinite(rssPages) ? rssPages : 0) * PAGE_KB };
}

export function listProcesses(procRoot = '/proc'): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const name of readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const info = parseProcStat(readFileSync(join(procRoot, name, 'stat'), 'utf8'));
      if (!info) continue;
      try {
        // The kernel's process name is no help for Node programs (they are all "MainThread"),
        // so the protect list is also matched against what was actually started.
        const words = readFileSync(join(procRoot, name, 'cmdline'), 'utf8').split('\0').filter(Boolean).slice(0, 2);
        info.argv = words.map((word) => word.split('/').pop() ?? word);
      } catch {
        // Not readable; the process name alone decides.
      }
      out.push(info);
    } catch {
      // The process ended while we were reading.
    }
  }
  return out;
}

/** The pids inside a cgroup v2 directory, including its child groups. */
export function cgroupPids(dir: string): Set<number> {
  const pids = new Set<number>();
  const walk = (d: string): void => {
    try {
      for (const line of readFileSync(join(d, 'cgroup.procs'), 'utf8').split('\n')) {
        if (line.trim()) pids.add(Number(line));
      }
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(d, entry.name));
      }
    } catch {
      // Group went away.
    }
  };
  walk(dir);
  return pids;
}

export interface Group {
  pgid: number;
  rssKb: number;
  pids: number[];
  comms: string[];
}

export interface PickOptions {
  /** Prefixes of a process name, or of the program or script it runs, that make a whole group untouchable. */
  protect: readonly string[];
  /** The agent's own pid; its group is never picked. */
  selfPid: number;
  /** Memory in use on the machine, to judge whether the group is worth freezing. */
  usedKb: number;
  minSharePct: number;
  /** Only consider these pids (the cgroup that is being watched). */
  only?: ReadonlySet<number> | null;
}

/**
 * Pick the process group to pause: the one that holds the most memory, unless it contains
 * something that must keep running. Returns null when no group is both safe and worth it.
 */
export function pickGroup(procs: readonly ProcInfo[], options: PickOptions): Group | null {
  const self = procs.find((p) => p.pid === options.selfPid);
  const groups = new Map<number, Group & { blocked: boolean }>();
  for (const p of procs) {
    if (options.only && !options.only.has(p.pid)) continue;
    let g = groups.get(p.pgid);
    if (!g) {
      g = { pgid: p.pgid, rssKb: 0, pids: [], comms: [], blocked: false };
      groups.set(p.pgid, g);
    }
    g.rssKb += p.rssKb;
    g.pids.push(p.pid);
    if (!g.comms.includes(p.comm)) g.comms.push(p.comm);
    const kernelThread = p.ppid === 2 || p.pid === 2;
    const protectedName = options.protect.some((prefix) => p.comm.startsWith(prefix) || (p.argv ?? []).some((word) => word.startsWith(prefix)));
    if (p.pid === 1 || p.pgid <= 1 || kernelThread || protectedName || p.pid === options.selfPid || (self && p.pgid === self.pgid)) g.blocked = true;
  }
  const candidates = [...groups.values()].filter((g) => !g.blocked && g.rssKb > 0).sort((a, b) => b.rssKb - a.rssKb);
  const top = candidates[0];
  if (!top) return null;
  if (options.usedKb > 0 && (100 * top.rssKb) / options.usedKb < options.minSharePct) return null;
  return { pgid: top.pgid, rssKb: top.rssKb, pids: top.pids, comms: top.comms };
}

export interface FrozenGroup extends Group {
  at: number;
  /** True when only `pids` were signalled and not the whole group. */
  pidsOnly?: boolean;
  /** Command line and working directory of the group leader, so a resume hook can start it again. */
  cmdline: string[];
  cwd: string | null;
}

export function describeLeader(pgid: number, procRoot = '/proc'): { cmdline: string[]; cwd: string | null } {
  let cmdline: string[] = [];
  let cwd: string | null = null;
  try {
    cmdline = readFileSync(join(procRoot, String(pgid), 'cmdline'), 'utf8').split('\0').filter(Boolean);
  } catch {
    // Not readable; leave empty.
  }
  try {
    cwd = readlinkSync(join(procRoot, String(pgid), 'cwd'));
  } catch {
    cwd = null;
  }
  return { cmdline, cwd };
}

function signal(pgid: number, pids: readonly number[] | null | undefined, sig: 'SIGSTOP' | 'SIGCONT'): boolean {
  if (!pids) {
    try {
      process.kill(-pgid, sig);
      return true;
    } catch {
      return false;
    }
  }
  let any = false;
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
      any = true;
    } catch {
      // That one is gone already.
    }
  }
  return any;
}

/**
 * SIGSTOP every process of the group. The processes keep their memory; they just stop asking for
 * more. With `pids`, only those processes are signalled: when the agent watches one cgroup, a
 * process group can reach outside it, and those members must be left alone.
 */
export function freezeGroup(pgid: number, pids?: readonly number[] | null): boolean {
  return signal(pgid, pids, 'SIGSTOP');
}

export function thawGroup(pgid: number, pids?: readonly number[] | null): boolean {
  return signal(pgid, pids, 'SIGCONT');
}
