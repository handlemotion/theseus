import type { Policy } from './policy.ts';
import type { Sample } from './signals.ts';
import { SIZE_SPECS, usableMemKb, type Size } from './sizes.ts';

export type GrowReason = 'oom_kill' | 'memory_pressure' | 'low_memory' | 'cpu_pressure' | 'manual';

export type Action =
  | { kind: 'none' }
  | { kind: 'grow'; reason: GrowReason; urgent: boolean; detail: string }
  | { kind: 'shrink'; reason: 'idle' | 'manual'; detail: string };

/** What the engine remembers between samples. Plain data, so it can be stored or sent anywhere. */
export interface EngineState {
  prev: { t: number; oomKills: number; memFullTotalUs: number; availablePct: number } | null;
  /** Since when the grow condition has held without a break. */
  growSince: number | null;
  cpuSince: number | null;
  /** Since when every shrink condition has held without a break. */
  idleSince: number | null;
  /** An OOM kill was seen and no grow has been requested for it yet. */
  oomPending: boolean;
  /** Smoothed busy CPU (about one minute), so one short spike does not reset the idle clock. */
  cpuEwma: number | null;
  /** Memory plus swap still free over the last few seconds, to measure how fast it is going. */
  recent: { t: number; headroomKb: number }[];
  /** No action is emitted before this time: a request is out, or the controller said wait. */
  quietUntil: number;
  lastResize: { at: number; direction: 'grow' | 'shrink' } | null;
}

export interface EngineContext {
  /** The size the machine has now, when known. */
  current: Size | null;
  /** False when policy or plan leave no bigger size. */
  canGrow: boolean;
  /** The size a shrink would move to, or null when there is none. */
  smaller: Size | null;
  /** A hold or a running job blocks shrinking. */
  shrinkInhibited: boolean;
}

/** The numbers behind a decision, for `theseus status` and for dry runs. */
export interface View {
  availablePct: number;
  swapUsedPct: number;
  usedKb: number;
  memSome10: number;
  memFull10: number;
  /** Memory "full" stall over the last sample interval, percent. */
  memFullNow: number;
  /** Seconds until RAM and swap are gone at the current rate. Null while memory is not shrinking. */
  exhaustedInSec: number | null;
  cpuSome60: number;
  cpuBusyPct: number | null;
  newOomKills: number;
  pressure: boolean;
  low: boolean;
  growForSec: number;
  idleForSec: number;
  fitsSmaller: boolean | null;
  notes: string[];
}

export interface Decision {
  action: Action;
  /** True while an OOM kill looks imminent and policy allows freezing the heaviest process group. */
  freeze: boolean;
  view: View;
}

export function newEngineState(): EngineState {
  return { prev: null, growSince: null, cpuSince: null, idleSince: null, oomPending: false, cpuEwma: null, recent: [], quietUntil: 0, lastResize: null };
}

/** How far back the engine looks to measure how fast memory is going. */
const RATE_WINDOW_MS = 5000;

/** After an action is emitted the engine stays quiet this long, so one problem is one request. */
export const REQUEST_RETRY_SEC = 30;

const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * Feed one sample, get one decision. Mutates `state`.
 *
 * Grow needs pressure that lasts (or an OOM kill). Shrink needs the workload to fit the smaller size
 * with room to spare for many minutes. The two thresholds are far apart on purpose: that gap, the
 * cooldown and the quiet period after each request are what keep a machine from flapping.
 */
export function step(state: EngineState, s: Sample, policy: Policy, ctx: EngineContext): Decision {
  const g = policy.grow;
  const sh = policy.shrink;
  const f = policy.freeze;
  const notes: string[] = [];

  const availablePct = s.memTotalKb > 0 ? (100 * s.memAvailableKb) / s.memTotalKb : 100;
  const swapUsedKb = Math.max(0, s.swapTotalKb - s.swapFreeKb);
  // A machine with no swap has nothing left to fall back on, so it counts as "swap full".
  const swapUsedPct = s.swapTotalKb > 0 ? (100 * swapUsedKb) / s.swapTotalKb : 100;
  const usedKb = Math.max(0, s.memTotalKb - s.memAvailableKb) + swapUsedKb;

  const prev = state.prev;
  // A counter that goes backwards means a new machine or a new cgroup: start over.
  const newOomKills = prev && s.oomKills >= prev.oomKills ? s.oomKills - prev.oomKills : 0;
  let memFullNow = s.mem.full10;
  if (prev && s.t > prev.t && s.mem.fullTotalUs >= prev.memFullTotalUs) {
    memFullNow = Math.min(100, (100 * (s.mem.fullTotalUs - prev.memFullTotalUs)) / ((s.t - prev.t) * 1000));
  }
  const dtSec = prev && s.t > prev.t ? (s.t - prev.t) / 1000 : 0;
  // The sample after a kill shows the memory the victim gave back, so judge by the sample before it too.
  const tightestPct = Math.min(availablePct, prev ? prev.availablePct : availablePct);
  state.prev = { t: s.t, oomKills: s.oomKills, memFullTotalUs: s.mem.fullTotalUs, availablePct };

  if (s.cpuBusyPct !== null) {
    const alpha = state.cpuEwma === null || dtSec <= 0 ? 1 : 1 - Math.exp(-dtSec / 60);
    state.cpuEwma = state.cpuEwma === null ? s.cpuBusyPct : state.cpuEwma + alpha * (s.cpuBusyPct - state.cpuEwma);
  }

  // How fast is free memory going? On a machine with fast swap PSI stays near zero right up to
  // the OOM kill (see test/traces/oom-ramp.jsonl), so the rate is the only early warning there is.
  const headroomKb = s.memAvailableKb + s.swapFreeKb;
  state.recent = [...(state.recent ?? []).filter((r) => s.t - r.t <= RATE_WINDOW_MS && r.t < s.t), { t: s.t, headroomKb }];
  const oldest = state.recent[0] as { t: number; headroomKb: number };
  const spanSec = (s.t - oldest.t) / 1000;
  const lossKbPerSec = spanSec >= 1.5 ? (oldest.headroomKb - headroomKb) / spanSec : 0;
  const exhaustedInSec = lossKbPerSec > 0 ? headroomKb / lossKbPerSec : null;

  // --- grow -----------------------------------------------------------------------------------
  // PSI also rises when a memory-limited container thrashes inside a machine with plenty of free
  // RAM. A bigger machine does not help that container, so PSI only counts while RAM is tight.
  const psiHigh = s.mem.some10 >= g.psiSomeAvg10 || s.mem.full10 >= g.psiFullAvg10;
  const ramTight = availablePct <= g.psiMaxAvailablePct;
  const pressure = psiHigh && ramTight;
  if (psiHigh && !ramTight) notes.push('memory PSI is high but ' + round1(availablePct) + '% of RAM is available: a memory-limited container, not the machine');
  const low = availablePct <= g.availablePct && swapUsedPct >= g.swapUsedPct;
  // Not low yet, but at this rate there is nothing left within seconds: do not wait for the proof.
  const near = availablePct <= 2 * g.availablePct;
  const imminent = near && exhaustedInSec !== null && exhaustedInSec <= g.horizonSec;
  state.growSince = pressure || low ? (state.growSince ?? s.t) : null;
  if (newOomKills > 0 && g.onOomKill) {
    // The counter also counts kills inside a memory-limited container. Those are the container's
    // limit, not the machine's, and a bigger machine would not have prevented them.
    if (tightestPct <= g.psiMaxAvailablePct) state.oomPending = true;
    else notes.push('an OOM kill happened with ' + round1(tightestPct) + '% of RAM available: a container hit its own limit, growing the machine would not help');
  }

  const cpuHigh = g.cpu.enabled && s.cpu.some60 >= g.cpu.psiSomeAvg60;
  state.cpuSince = cpuHigh ? (state.cpuSince ?? s.t) : null;

  const swapNearlyFull = s.swapTotalKb === 0 || (100 * s.swapFreeKb) / s.swapTotalKb <= 10;
  const critical = availablePct <= f.availablePct && swapNearlyFull;
  const closing = near && exhaustedInSec !== null && exhaustedInSec <= f.horizonSec;
  const freeze = f.enabled && !policy.dryRun && ctx.canGrow && (critical || closing);
  const urgent = state.oomPending || critical || imminent || s.mem.full10 >= 2 * g.psiFullAvg10;

  const quiet = s.t < state.quietUntil;
  const sinceResizeSec = state.lastResize ? (s.t - state.lastResize.at) / 1000 : Infinity;
  const cooling = sinceResizeSec < policy.cooldownSec;

  let action: Action = { kind: 'none' };
  const growForSec = state.growSince === null ? 0 : (s.t - state.growSince) / 1000;
  let wantGrow: Action | null = null;
  if (state.oomPending) {
    wantGrow = { kind: 'grow', reason: 'oom_kill', urgent: true, detail: 'the kernel OOM killer fired (' + s.oomKills + ' kills so far)' };
  } else if (imminent || freeze) {
    wantGrow = {
      kind: 'grow',
      reason: 'low_memory',
      urgent: true,
      detail: round1(availablePct) + '% of RAM available' + (exhaustedInSec === null ? '' : '; at this rate RAM and swap are gone in ' + Math.max(1, Math.round(exhaustedInSec)) + ' s'),
    };
  } else if (state.growSince !== null && growForSec >= g.sustainSec) {
    wantGrow = low
      ? { kind: 'grow', reason: 'low_memory', urgent, detail: round1(availablePct) + '% of RAM available, ' + round1(swapUsedPct) + '% of swap used, for ' + Math.round(growForSec) + ' s' }
      : { kind: 'grow', reason: 'memory_pressure', urgent, detail: 'memory PSI some=' + s.mem.some10 + ' full=' + s.mem.full10 + ' (avg10) for ' + Math.round(growForSec) + ' s' };
  } else if (state.cpuSince !== null && (s.t - state.cpuSince) / 1000 >= g.cpu.sustainSec) {
    wantGrow = { kind: 'grow', reason: 'cpu_pressure', urgent: false, detail: 'CPU PSI some avg60=' + s.cpu.some60 + ' for ' + Math.round((s.t - state.cpuSince) / 1000) + ' s' };
  }
  if (wantGrow) {
    // Growing again after a grow is not flapping. Growing right after a shrink is, unless the
    // shrink was plainly wrong (an OOM kill) or the machine is about to fall over.
    const blockedByCooldown = cooling && state.lastResize?.direction === 'shrink' && !wantGrow.urgent;
    if (!ctx.canGrow) {
      notes.push('would grow (' + wantGrow.reason + ') but there is no bigger size to move to');
      state.oomPending = false;
    } else if (quiet) {
      notes.push('grow already requested; waiting');
    } else if (blockedByCooldown) {
      notes.push('would grow (' + wantGrow.reason + ') but the last shrink was ' + Math.round(sinceResizeSec) + ' s ago (cooldown ' + policy.cooldownSec + ' s)');
    } else {
      action = wantGrow;
      state.oomPending = false;
    }
  }

  // --- shrink ---------------------------------------------------------------------------------
  let fitsSmaller: boolean | null = null;
  let idle = false;
  if (ctx.smaller) {
    const smaller = SIZE_SPECS[ctx.smaller];
    fitsSmaller = usedKb <= (sh.fitPct / 100) * usableMemKb(ctx.smaller);
    const calm = s.mem.some60 <= sh.psiSomeAvg60 && !psiHigh && !low && !imminent && newOomKills === 0;
    const busyCores = state.cpuEwma === null ? 0 : (state.cpuEwma / 100) * s.vcpus;
    const cpuFits = busyCores <= (sh.cpuBusyPct / 100) * smaller.vcpu;
    if (!cpuFits) notes.push('CPU would not fit ' + ctx.smaller + ' (' + round1(busyCores) + ' cores busy)');
    if (ctx.shrinkInhibited) notes.push('shrink is on hold');
    idle = fitsSmaller && calm && cpuFits && !ctx.shrinkInhibited;
  }
  state.idleSince = idle ? (state.idleSince ?? s.t) : null;
  const idleForSec = state.idleSince === null ? 0 : (s.t - state.idleSince) / 1000;
  if (action.kind === 'none' && idle && ctx.smaller && idleForSec >= sh.afterIdleMin * 60) {
    if (quiet) notes.push('shrink already requested; waiting');
    else if (cooling) notes.push('would shrink but the last resize was ' + Math.round(sinceResizeSec) + ' s ago (cooldown ' + policy.cooldownSec + ' s)');
    else {
      action = {
        kind: 'shrink',
        reason: 'idle',
        detail: Math.round(usedKb / 1024) + ' MB in use fits ' + ctx.smaller + ' and has for ' + Math.round(idleForSec / 60) + ' min',
      };
    }
  }

  if (action.kind !== 'none') state.quietUntil = s.t + REQUEST_RETRY_SEC * 1000;

  return {
    action,
    freeze: freeze && (action.kind === 'grow' || quiet),
    view: {
      availablePct: round1(availablePct),
      swapUsedPct: s.swapTotalKb > 0 ? round1(swapUsedPct) : 0,
      usedKb,
      memSome10: s.mem.some10,
      memFull10: s.mem.full10,
      memFullNow: round1(memFullNow),
      exhaustedInSec: exhaustedInSec === null ? null : round1(exhaustedInSec),
      cpuSome60: s.cpu.some60,
      cpuBusyPct: state.cpuEwma === null ? null : round1(state.cpuEwma),
      newOomKills,
      pressure,
      low: low || imminent,
      growForSec: Math.round(growForSec),
      idleForSec: Math.round(idleForSec),
      fitsSmaller,
      notes,
    },
  };
}

/** Tell the engine that the machine was resized, so the cooldown and the idle clock start again. */
export function noteResize(state: EngineState, at: number, direction: 'grow' | 'shrink'): void {
  state.lastResize = { at, direction };
  state.growSince = null;
  state.cpuSince = null;
  state.idleSince = null;
  state.oomPending = false;
  state.recent = [];
  state.quietUntil = 0;
}

/** One point of boat's own monitoring (GET /sandboxes/{id}/metrics): a 30-second sample. */
export interface MetricPoint {
  ts: number;
  cpuPct: number;
  memPct: number;
  memUsedMB?: number;
  memTotalMB?: number;
}

/**
 * Decide from boat's metrics alone, with no agent in the sandbox. This is coarse: one sample each
 * 30 seconds and no PSI, so it cannot get ahead of an OOM kill. It is good enough to shrink an idle
 * machine and to grow one that sits near its limit.
 */
export function decideFromMetrics(points: readonly MetricPoint[], policy: Policy, ctx: EngineContext, now: number): Action {
  const recent = points.filter((p) => p.ts <= now).sort((a, b) => a.ts - b.ts);
  if (recent.length === 0) return { kind: 'none' };
  const last2 = recent.slice(-2);
  const fresh = last2.every((p) => now - p.ts <= 180_000);
  const highPct = 100 - policy.grow.availablePct;
  if (ctx.canGrow && last2.length === 2 && fresh && last2.every((p) => p.memPct >= highPct)) {
    const p = last2[1] as MetricPoint;
    return { kind: 'grow', reason: 'low_memory', urgent: false, detail: 'boat metrics show memory at ' + p.memPct + '% for the last two samples' };
  }
  if (!ctx.smaller || ctx.shrinkInhibited) return { kind: 'none' };
  const windowMs = policy.shrink.afterIdleMin * 60_000;
  const win = recent.filter((p) => now - p.ts <= windowMs);
  const first = win[0];
  // Need samples that cover most of the window; a sandbox that just resumed has too few.
  if (!first || win.length < 3 || now - first.ts < windowMs * 0.8) return { kind: 'none' };
  const smaller = SIZE_SPECS[ctx.smaller];
  const current = ctx.current ? SIZE_SPECS[ctx.current] : null;
  const fitMB = ((policy.shrink.fitPct / 100) * usableMemKb(ctx.smaller)) / 1024;
  const fits = win.every((p) => {
    const usedMB = p.memUsedMB ?? (current ? (p.memPct / 100) * current.memoryGB * 1024 : Infinity);
    const busyCores = current ? (p.cpuPct / 100) * current.vcpu : Infinity;
    return usedMB <= fitMB && busyCores <= (policy.shrink.cpuBusyPct / 100) * smaller.vcpu;
  });
  if (!fits) return { kind: 'none' };
  return { kind: 'shrink', reason: 'idle', detail: 'boat metrics show the workload fits ' + ctx.smaller + ' for ' + policy.shrink.afterIdleMin + ' min' };
}
